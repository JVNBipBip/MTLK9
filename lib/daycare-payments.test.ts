import { daycareMemoryDb } from "./daycare-test-db";
import { getAdminDb } from "./firebase-admin";
import {
  getOrCreateSquareCustomer,
  getSquareConfigAsync,
  squareRequest,
} from "./square";
import {
  createDaycareCheckout,
  daycareSquarePhone,
  daycareTaxIds,
  reconcileDaycarePass,
  reconcileDaycareWebhook,
} from "./daycare-payments";
import { daycareHash } from "./daycare-booking-store";
jest.mock("./firebase-admin", () => ({ getAdminDb: jest.fn() }));
jest.mock("./square", () => ({
  getOrCreateSquareCustomer: jest.fn(),
  getSquareConfigAsync: jest.fn(),
  squareRequest: jest.fn(),
}));
let memory: ReturnType<typeof daycareMemoryDb>;
const account = {
  id: "a".repeat(64),
  accessHash: "hash",
  secondDog: false,
  locale: "en" as const,
};
const taxes = [
  {
    id: "gst",
    tax_data: {
      enabled: true,
      applies_to_custom_amounts: true,
      inclusion_type: "ADDITIVE",
      tax_type_id: "ca_gst",
      percentage: "5.0",
    },
  },
  {
    id: "qst",
    tax_data: {
      enabled: true,
      applies_to_custom_amounts: true,
      inclusion_type: "ADDITIVE",
      tax_type_id: "ca_qst",
      percentage: "9.975",
    },
  },
];
const input = {
  requestId: "55555555-1111-4444-9999-111111111111",
  stay: "half" as const,
  addOns: [],
  visits: 1 as const,
};
beforeEach(() => {
  jest.resetAllMocks();
  memory = daycareMemoryDb();
  jest.mocked(getAdminDb).mockReturnValue(memory.db);
  jest.mocked(getSquareConfigAsync).mockResolvedValue({
    locationId: "location",
    accessToken: "not-real",
    apiVersion: "test",
    baseUrl: "https://connect.squareupsandbox.com",
  });
  jest.mocked(getOrCreateSquareCustomer).mockResolvedValue("customer");
  memory.data.set(`daycare_applications/${account.id}`, {
    status: "approved",
    accessHash: "hash",
    answers: { ownerEmail: "qa@example.com" },
  });
});
function checkoutMock() {
  jest.mocked(squareRequest).mockImplementation(async (path, init) => {
    if (path.startsWith("/v2/catalog")) return { objects: taxes } as any;
    if (path === "/v2/orders/calculate")
      return {
        order: { total_money: { amount: Math.round(JSON.parse(String(init.body)).order.line_items[0].base_price_money.amount * 1.14975), currency: "CAD" } },
      } as any;
    if (path === "/v2/online-checkout/payment-links")
      return {
        payment_link: {
          id: "link",
          order_id: "order",
          url: "https://sandbox.square.link/test",
        },
      } as any;
    throw new Error(`Unexpected test request ${path}`);
  });
}
test("checkout uses server prices, merchant taxes, stable idempotency and no PII in redirect", async () => {
  checkoutMock();
  const result = await createDaycareCheckout(account, input);
  expect(result.url).toBe("https://sandbox.square.link/test");
  const body = JSON.parse(
    String(
      jest
        .mocked(squareRequest)
        .mock.calls.find(([p]) => p === "/v2/online-checkout/payment-links")![1]
        .body,
    ),
  );
  expect(body.order.line_items[0].base_price_money).toEqual({
    amount: 4000,
    currency: "CAD",
  });
  expect(body.order.taxes).toHaveLength(2);
  expect(body.idempotency_key).toBe(result.id);
  expect(body.checkout_options.redirect_url).toBe(
    "https://www.mtlcaninetraining.com/en/daycare/book?checkout=returned",
  );
  expect(memory.data.get(`daycare_passes/${result.id}`).status).toBe("pending");
  await createDaycareCheckout(account, input);
  expect(
    jest
      .mocked(squareRequest)
      .mock.calls.filter(([p]) => p.includes("payment-links")),
  ).toHaveLength(1);
  await expect(
    createDaycareCheckout(account, { ...input, stay: "full" }),
  ).rejects.toThrow("request_conflict");
});
test("new training purchases use $40 while existing checkout quotes retain their saved prices", async () => {
  checkoutMock();
  const trainingInput = { ...input, addOns: ["training" as const] };
  const result = await createDaycareCheckout(account, trainingInput);
  const pass = memory.data.get(`daycare_passes/${result.id}`);
  expect(pass.subtotalCents).toBe(8000);
  expect(pass.totalCents).toBe(9198);
  // Model an already-issued $35-training checkout: price changes must not rewrite its order.
  pass.subtotalCents = 7500;
  pass.totalCents = 8623;
  pass.order.line_items[0].base_price_money.amount = 7500;
  await createDaycareCheckout(account, trainingInput);
  expect(pass.subtotalCents).toBe(7500);
  expect(pass.totalCents).toBe(8623);
  expect(jest.mocked(squareRequest).mock.calls.filter(([path]) => path.includes("payment-links"))).toHaveLength(1);
});
test("a household login purchases for the second dog with its own balance and the extra 30%", async () => {
  checkoutMock();
  const secondId="b".repeat(64);
  memory.data.get(`daycare_applications/${account.id}`).answers.dogName="First dog";
  memory.data.set(`daycare_applications/${secondId}`,{status:"approved",accessHash:"second-hash",secondDogOf:account.id,answers:{ownerEmail:"qa@example.com",dogName:"Second dog"}});
  memory.data.set(`daycare_households/${daycareHash("qa@example.com")}`,{primaryId:account.id,secondDogId:secondId});
  const secondAccount={...account,id:secondId,accessHash:"second-hash",secondDog:true,principal:account};
  const result=await createDaycareCheckout(secondAccount,{...input,visits:5,addOns:["training"]});
  expect(memory.data.get(`daycare_passes/${result.id}`)).toMatchObject({applicationId:secondId,secondDog:true,subtotalCents:26600});
  memory.data.get(`daycare_applications/${account.id}`).status="revoked";
  jest.mocked(squareRequest).mockClear();
  await expect(createDaycareCheckout(secondAccount,{...input,requestId:"55555555-1111-4444-9999-222222222222"})).rejects.toThrow("unauthorized");
  expect(jest.mocked(squareRequest).mock.calls.some(([path])=>path.includes("payment-links"))).toBe(false);
});
function paymentLinkBody() {
  return JSON.parse(
    String(
      jest
        .mocked(squareRequest)
        .mock.calls.find(([p]) => p === "/v2/online-checkout/payment-links")![1]
        .body,
    ),
  );
}
test("checkout links the owner's Square customer once and prefills email and phone", async () => {
  checkoutMock();
  Object.assign(memory.data.get(`daycare_applications/${account.id}`).answers, {
    ownerName: "Q A",
    ownerEmail: " QA@Example.com ",
    ownerPhone: "(514) 555-0100",
  });
  const result = await createDaycareCheckout(account, input);
  expect(getOrCreateSquareCustomer).toHaveBeenCalledWith({
    name: "Q A",
    email: "qa@example.com",
    phone: "+15145550100",
  });
  const body = paymentLinkBody();
  expect(body.order.customer_id).toBe("customer");
  expect(body.pre_populated_data).toEqual({
    buyer_email: "qa@example.com",
    buyer_phone_number: "+15145550100",
  });
  expect(memory.data.get(`daycare_passes/${result.id}`).squareCustomerId).toBe("customer");
  expect(memory.data.get(`daycare_applications/${account.id}`)).toMatchObject({
    squareCustomerId: "customer",
    squareCustomerStatus: "linked",
  });
  // A later purchase reuses the saved link instead of searching Square again.
  await createDaycareCheckout(account, {
    ...input,
    requestId: "55555555-1111-4444-9999-333333333333",
  });
  expect(getOrCreateSquareCustomer).toHaveBeenCalledTimes(1);
});
test("a phone Square rejects is retried without it", async () => {
  checkoutMock();
  memory.data.get(`daycare_applications/${account.id}`).answers.ownerPhone = "514 555 0100";
  jest
    .mocked(getOrCreateSquareCustomer)
    .mockRejectedValueOnce(new Error("INVALID_PHONE_NUMBER"))
    .mockResolvedValueOnce("customer");
  await createDaycareCheckout(account, input);
  expect(jest.mocked(getOrCreateSquareCustomer).mock.calls[1][0]).toEqual({
    name: "",
    email: "qa@example.com",
  });
  expect(paymentLinkBody().order.customer_id).toBe("customer");
});
test("a Square customer outage never blocks checkout", async () => {
  checkoutMock();
  jest.mocked(getOrCreateSquareCustomer).mockRejectedValue(new Error("Square down"));
  const result = await createDaycareCheckout(account, input);
  expect(result.url).toBe("https://sandbox.square.link/test");
  expect(paymentLinkBody().order.customer_id).toBeUndefined();
  expect(memory.data.get(`daycare_passes/${result.id}`).squareCustomerId).toBeNull();
  expect(memory.data.get(`daycare_applications/${account.id}`)).toMatchObject({
    squareCustomerStatus: "failed",
    squareCustomerError: "Square down",
  });
});
test.each([
  ["514-555-0100", "+15145550100"],
  ["+1 (514) 555-0100", "+15145550100"],
  ["555-0100", undefined],
  ["+33 1 23 45 67 89", undefined],
  [undefined, undefined],
])("phone %p normalizes to %p", (raw, expected) => {
  expect(daycareSquarePhone(raw)).toBe(expected);
});
test("missing or altered tax configuration fails closed", async () => {
  jest.mocked(squareRequest).mockResolvedValue({ objects: [taxes[0]] });
  await expect(daycareTaxIds()).rejects.toThrow("tax_configuration");
});
test("a refunded purchase cannot reuse its old checkout link", async () => {
  checkoutMock();
  const result = await createDaycareCheckout(account, input);
  memory.data.get(`daycare_passes/${result.id}`).status = "payment_review";
  await expect(createDaycareCheckout(account, input)).rejects.toThrow(
    "payment_required",
  );
});
function paymentFixture(
  options: {
    amount?: number;
    status?: string;
    refunded?: number;
    currency?: string;
    location?: string;
    reference?: string;
    expectedCustomer?: string;
    paymentCustomer?: string;
  } = {},
) {
  const id = `dc_${"a".repeat(36)}`;
  memory.data.set(`daycare_passes/${id}`, {
    applicationId: account.id,
    orderId: "order",
    totalCents: 4599,
    status: "pending",
    allocations: {},
    ...(options.expectedCustomer ? { squareCustomerId: options.expectedCustomer } : {}),
  });
  jest.mocked(squareRequest).mockImplementation(async (path) =>
    path.startsWith("/v2/orders/")
      ? ({
          order: {
            id: "order",
            reference_id: options.reference || id,
            location_id: options.location || "location",
            total_money: {
              amount: 4599,
              currency: options.currency || "CAD",
            },
            tenders: [{ payment_id: "payment" }],
          },
        } as any)
      : ({
          payment: {
            id: "payment",
            order_id: "order",
            location_id: "location",
            status: options.status || "COMPLETED",
            customer_id: options.paymentCustomer,
            amount_money: { amount: options.amount ?? 4599, currency: "CAD" },
            refunded_money: { amount: options.refunded || 0 },
          },
        } as any),
  );
  return id;
}
test("verified completed payment credits once; repeated webhooks never reset used visits", async () => {
  const id = paymentFixture();
  await reconcileDaycarePass(id);
  expect(memory.data.get(`daycare_passes/${id}`).status).toBe("paid");
  memory.data.get(`daycare_passes/${id}`).allocations = {
    b: { status: "booked" },
  };
  await reconcileDaycarePass(id);
  expect(memory.data.get(`daycare_passes/${id}`).allocations).toEqual({
    b: { status: "booked" },
  });
});
test.each([{ status: "APPROVED" }, { status: "FAILED" }, { amount: 4000 }])(
  "uncompleted/underpaid payments do not unlock credits: %p",
  async (options) => {
    const id = paymentFixture(options);
    await reconcileDaycarePass(id);
    expect(memory.data.get(`daycare_passes/${id}`).status).toBe("pending");
  },
);
test.each([
  { currency: "USD" },
  { location: "other" },
  { reference: "another-order" },
])("mismatched order fails closed: %p", async (options) => {
  const id = paymentFixture(options);
  await expect(reconcileDaycarePass(id)).rejects.toThrow("payment_mismatch");
});
test.each([
  [{ expectedCustomer: "customer", paymentCustomer: "customer" }, false],
  [{ expectedCustomer: "customer", paymentCustomer: "duplicate" }, true],
  [{ paymentCustomer: "duplicate" }, false],
])("payment customer check %p flags mismatch: %p", async (options, mismatch) => {
  const id = paymentFixture(options);
  await reconcileDaycarePass(id);
  expect(memory.data.get(`daycare_passes/${id}`)).toMatchObject({
    status: "paid",
    paymentCustomerIds: [options.paymentCustomer],
    squareCustomerMismatch: mismatch,
  });
});
test("refund detection blocks additional usage and flags existing bookings for staff", async () => {
  const id = paymentFixture({ refunded: 100 });
  await reconcileDaycarePass(id);
  expect(memory.data.get(`daycare_passes/${id}`).status).toBe("payment_review");
});

test("matches a payment webhook to its order, records repeat vs new credits and fails closed while Square is settling",async()=>{
  const id=paymentFixture();
  jest.mocked(getAdminDb).mockReturnValue({...memory.db,collection:(n:string)=>({...memory.db.collection(n),where:(_f:string,_op:string,order:string)=>({limit:()=>({get:async()=>({empty:order!=="order",docs:[{id}]})})})})} as any);
  const event={data:{object:{payment:{order_id:"order",status:"COMPLETED"}}}};
  await expect(reconcileDaycareWebhook(event)).resolves.toBe("credited");
  await expect(reconcileDaycareWebhook(event)).resolves.toBe("already_paid");
  await expect(reconcileDaycareWebhook({data:{object:{order_updated:{order_id:"unrelated"}}}})).resolves.toBe("not_daycare");
  paymentFixture({status:"APPROVED"});
  await expect(reconcileDaycareWebhook(event)).rejects.toThrow("settlement_pending");
  await expect(reconcileDaycareWebhook({data:{object:{refund:{order_id:"order",status:"COMPLETED"}}}})).rejects.toThrow("settlement_pending");
  expect(memory.data.get("daycare_passes/"+id).status).toBe("pending");
});
test("persists an optional unpaid itinerary without creating bookings or allowing an out-of-window wishlist",async()=>{
  checkoutMock();
  // Fake the whole clock, not just Date.now: the pass is stamped with `new Date()`,
  // and a retry derives "today" from that stamp.
  jest.useFakeTimers({now:Date.parse("2026-11-03T16:00:00Z"),doNotFake:["nextTick","setImmediate","queueMicrotask"]});
  try{
    const result=await createDaycareCheckout(account,{...input,visits:5,plannedDates:["2026-11-10","2026-11-09"]});
    expect(memory.data.get("daycare_passes/"+result.id)).toMatchObject({plannedDates:["2026-11-09","2026-11-10"],allocations:{},status:"pending"});
    expect([...memory.data.keys()].some(k=>k.startsWith("daycare_days/"))).toBe(false);
    await expect(createDaycareCheckout(account,{...input,visits:5,plannedDates:["2026-11-09","2026-12-07"]})).rejects.toThrow("bundle_window");
  }finally{jest.useRealTimers();jest.restoreAllMocks();}
});
