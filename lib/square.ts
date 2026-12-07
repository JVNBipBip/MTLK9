import { getAdminDb } from "@/lib/firebase-admin"
import { SQUARE_TOKENS_COLLECTION } from "@/lib/domain"
import { getSquareLocationId } from "@/lib/square-service-config"
import { composeSquareCustomerNote, parseStaffNoteFromSquareNote } from "@/lib/square-customer-note"

const SQUARE_BASE_URL_BY_ENV = {
  production: "https://connect.squareup.com",
  sandbox: "https://connect.squareupsandbox.com",
} as const

type SquareEnv = keyof typeof SQUARE_BASE_URL_BY_ENV

const REFRESH_BUFFER_MS = 60 * 60 * 1000 // refresh if expiring within 1 hour
const OAUTH_RECONNECT_MESSAGE =
  "Square OAuth token is expired or cannot be refreshed. Reconnect Square in the admin before taking bookings."

function allowEnvTokenFallbackAfterOAuthFailure() {
  return process.env.SQUARE_ALLOW_ENV_TOKEN_FALLBACK === "1"
}

async function tryRefreshOAuthToken(): Promise<boolean> {
  const url = process.env.SQUARE_OAUTH_REFRESH_URL?.trim()
  if (!url) return false
  try {
    const secret = process.env.SQUARE_OAUTH_REFRESH_SECRET?.trim()
    const res = await fetch(url, {
      method: "POST",
      cache: "no-store",
      headers: secret ? { "x-square-refresh-secret": secret } : undefined,
    })
    if (res.ok) return true
  } catch {
    /* ignore */
  }
  return false
}

/** OAuth first. Env token is only a bootstrap fallback unless explicitly allowed after OAuth failure. */
export async function getSquareConfigAsync() {
  const locationId = await getSquareLocationId()
  const env = (process.env.SQUARE_ENV || "sandbox") as SquareEnv
  const apiVersion = process.env.SQUARE_API_VERSION || "2025-10-16"

  if (!locationId) throw new Error("Missing location. Set in Admin → Service Mapping or SQUARE_LOCATION_ID env.")
  if (!SQUARE_BASE_URL_BY_ENV[env]) throw new Error("Invalid SQUARE_ENV. Use sandbox or production.")

  let foundOAuthConnection = false
  try {
    const db = getAdminDb()
    const snap = await db.collection(SQUARE_TOKENS_COLLECTION).limit(5).get()
    const doc = snap.docs.find((d) => {
      const data = d.data()
      return data?.accessToken || data?.refreshToken
    })
    if (doc) {
      foundOAuthConnection = true
      const data = doc.data() as {
        accessToken?: string
        expiresAt?: string
        refreshToken?: string
      }
      const accessToken = data?.accessToken?.trim()
      const expiresAt = data?.expiresAt
      const expiresAtDate = expiresAt ? new Date(expiresAt) : null
      const isExpired = expiresAtDate ? expiresAtDate <= new Date() : false
      const expiresSoon = expiresAtDate ? expiresAtDate.getTime() - Date.now() < REFRESH_BUFFER_MS : false

      if (accessToken && !isExpired && !expiresSoon) {
        return {
          accessToken,
          locationId,
          apiVersion,
          baseUrl: SQUARE_BASE_URL_BY_ENV[env],
        }
      }

      if ((isExpired || expiresSoon) && data?.refreshToken?.trim()) {
        const refreshed = await tryRefreshOAuthToken()
        if (refreshed) return getSquareConfigAsync()
      }

      if (!allowEnvTokenFallbackAfterOAuthFailure()) {
        throw new Error(OAUTH_RECONNECT_MESSAGE)
      }
    }
  } catch (err) {
    if (foundOAuthConnection && !allowEnvTokenFallbackAfterOAuthFailure()) {
      throw err
    }
    /* fall through to env */
  }

  const accessToken = process.env.SQUARE_ACCESS_TOKEN?.trim()
  if (!accessToken) throw new Error("Missing SQUARE_ACCESS_TOKEN. Connect Square via OAuth in Admin or set SQUARE_ACCESS_TOKEN.")

  return {
    accessToken,
    locationId,
    apiVersion,
    baseUrl: SQUARE_BASE_URL_BY_ENV[env],
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1000), 60_000)
  }
  const date = Date.parse(header)
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(0, date - Date.now()), 60_000)
  }
  return null
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

const MAX_SQUARE_RETRIES = 5

export async function squareRequest<T>(path: string, init: RequestInit) {
  const cfg = await getSquareConfigAsync()
  let attempt = 0
  while (true) {
    const response = await fetch(`${cfg.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        "Square-Version": cfg.apiVersion,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    })

    const data = (await response.json().catch(() => null)) as { errors?: Array<{ detail?: string; code?: string }> } | null
    if (response.ok) return data as T

    const isRateLimited = response.status === 429
    const isTransient = response.status >= 500 && response.status < 600
    if ((isRateLimited || isTransient) && attempt < MAX_SQUARE_RETRIES) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"))
      const backoffMs = Math.min(30_000, 500 * 2 ** attempt)
      const jitterMs = Math.floor(Math.random() * 250)
      const waitMs = (retryAfterMs ?? backoffMs) + jitterMs
      attempt += 1
      console.warn(
        `[Square] ${response.status} ${path} — retrying in ${waitMs}ms (attempt ${attempt}/${MAX_SQUARE_RETRIES})`,
      )
      await sleep(waitMs)
      continue
    }

    const firstError = data?.errors?.[0]
    throw new Error(firstError?.detail || firstError?.code || `Square request failed with ${response.status}.`)
  }
}

export type SquareSearchAvailabilityResult = {
  availabilities?: Array<{
    start_at?: string
    appointment_segments?: Array<{
      service_variation_id?: string
      team_member_id?: string
      duration_minutes?: number
    }>
  }>
}

export async function searchSquareAvailability(input: {
  serviceVariationId: string
  teamMemberId?: string
  startAt: string
  endAt: string
}) {
  const cfg = await getSquareConfigAsync()
  const segmentFilter: Record<string, unknown> = {
    service_variation_id: input.serviceVariationId,
  }
  if (input.teamMemberId) {
    segmentFilter.team_member_id_filter = {
      any: [input.teamMemberId],
    }
  }
  return squareRequest<SquareSearchAvailabilityResult>("/v2/bookings/availability/search", {
    method: "POST",
    body: JSON.stringify({
      query: {
        filter: {
          start_at_range: {
            start_at: input.startAt,
            end_at: input.endAt,
          },
          location_id: cfg.locationId,
          segment_filters: [
            segmentFilter,
          ],
        },
      },
    }),
  })
}

export async function createSquareCustomer(input: {
  givenName: string
  emailAddress: string
  phoneNumber?: string
  note?: string
}) {
  return squareRequest<{ customer?: { id?: string } }>("/v2/customers", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: crypto.randomUUID(),
      given_name: input.givenName || undefined,
      email_address: input.emailAddress || undefined,
      phone_number: input.phoneNumber || undefined,
      note: input.note?.trim() || undefined,
    }),
  })
}

export async function searchSquareCustomerByEmail(emailAddress: string) {
  return squareRequest<{ customers?: Array<{ id?: string; email_address?: string }> }>("/v2/customers/search", {
    method: "POST",
    body: JSON.stringify({
      query: {
        filter: {
          email_address: {
            exact: emailAddress,
          },
        },
      },
      limit: 1,
    }),
  })
}

export async function getOrCreateSquareCustomer(input: { name: string; email: string; phone?: string }) {
  const normalizedEmail = input.email.trim().toLowerCase()
  if (!normalizedEmail) throw new Error("Customer email is required for Square booking.")

  const existing = await searchSquareCustomerByEmail(normalizedEmail)
  const existingId = existing.customers?.[0]?.id
  if (existingId) return existingId

  const created = await createSquareCustomer({
    givenName: input.name,
    emailAddress: normalizedEmail,
    phoneNumber: input.phone,
  })
  const customerId = created.customer?.id
  if (!customerId) throw new Error("Square customer could not be created.")
  return customerId
}

export async function getServiceVariationVersion(serviceVariationId: string) {
  const result = await squareRequest<{ object?: { version?: number } }>(`/v2/catalog/object/${serviceVariationId}`, {
    method: "GET",
  })
  const version = result.object?.version
  if (!version) throw new Error("Could not resolve Square service variation version.")
  return BigInt(version).toString()
}

export async function createSquareBooking(input: {
  customerId: string
  startAt: string
  serviceVariationId: string
  teamMemberId: string
  idempotencyKey: string
  note?: string
}) {
  const cfg = await getSquareConfigAsync()
  const serviceVariationVersion = await getServiceVariationVersion(input.serviceVariationId)
  return squareRequest<{ booking?: { id?: string; status?: string } }>("/v2/bookings", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: input.idempotencyKey,
      booking: {
        location_id: cfg.locationId,
        customer_id: input.customerId,
        start_at: input.startAt,
        appointment_segments: [
          {
            service_variation_id: input.serviceVariationId,
            service_variation_version: serviceVariationVersion,
            team_member_id: input.teamMemberId,
          },
        ],
        customer_note: input.note || undefined,
      },
    }),
  })
}

export type SquareCatalogObject = {
  id?: string
  type?: string
  is_deleted?: boolean
  present_at_all_locations?: boolean
  present_at_location_ids?: string[]
  absent_at_location_ids?: string[]
  item_variation_data?: {
    item_id?: string
    name?: string
    available_for_booking?: boolean
    team_member_ids?: string[]
    service_duration?: number
    price_money?: {
      amount?: number
      currency?: string
    }
  }
  item_data?: {
    name?: string
    product_type?: string
    description?: string
    variations?: SquareCatalogObject[]
  }
}

export async function retrieveSquareCatalogObject(objectId: string) {
  return squareRequest<{ object?: SquareCatalogObject }>(`/v2/catalog/object/${objectId}`, {
    method: "GET",
  })
}

export async function getServiceVariationDurationMinutes(serviceVariationId: string): Promise<number | null> {
  const result = await retrieveSquareCatalogObject(serviceVariationId)
  const durationMs = result.object?.item_variation_data?.service_duration
  if (!durationMs || durationMs <= 0) return null
  return Math.max(1, Math.round(durationMs / 60_000))
}

/**
 * Human-readable label for a catalog variation ID (ITEM_VARIATION), using Square item + variation names.
 * Returns null if the object is missing or not usable.
 */
export async function getCatalogVariationDisplayName(variationId: string): Promise<string | null> {
  const id = variationId.trim()
  if (!id) return null
  try {
    const { object: root } = await retrieveSquareCatalogObject(id)
    if (!root || root.is_deleted) return null
    const t = String(root.type || "").toUpperCase()

    if (t === "ITEM_VARIATION") {
      const varName = root.item_variation_data?.name?.trim() || ""
      const itemId = root.item_variation_data?.item_id?.trim()
      let itemName = ""
      if (itemId) {
        const { object: item } = await retrieveSquareCatalogObject(itemId)
        if (item && !item.is_deleted) {
          itemName = item.item_data?.name?.trim() || ""
        }
      }
      if (itemName && varName && varName !== itemName) {
        return `${itemName} — ${varName}`
      }
      if (itemName) return itemName
      if (varName) return varName
      return null
    }

    if (t === "ITEM") {
      return root.item_data?.name?.trim() || null
    }

    return null
  } catch {
    return null
  }
}

export async function createSquarePaymentLinkForVariation(input: {
  variationId: string
  quantity?: string
  buyerEmail?: string
  buyerPhoneNumber?: string
  note?: string
  redirectUrl?: string
  /** Correlates Square order → Firestore booking (webhook reads order.reference_id). */
  orderReferenceId?: string
}) {
  const cfg = await getSquareConfigAsync()
  return squareRequest<{ payment_link?: { id?: string; url?: string } }>("/v2/online-checkout/payment-links", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: crypto.randomUUID(),
      order: {
        location_id: cfg.locationId,
        ...(input.orderReferenceId ? { reference_id: input.orderReferenceId.slice(0, 40) } : {}),
        line_items: [
          {
            catalog_object_id: input.variationId,
            quantity: input.quantity || "1",
          },
        ],
      },
      checkout_options: {
        redirect_url: input.redirectUrl || undefined,
      },
      pre_populated_data: {
        buyer_email: input.buyerEmail || undefined,
        buyer_phone_number: input.buyerPhoneNumber || undefined,
      },
      description: input.note || undefined,
    }),
  })
}

/**
 * Line item for a multi-item Payment Link. Either `variationId` (catalog-backed)
 * OR `name` + `amountCents` + `currency` (ad-hoc) must be provided.
 */
export type SquarePaymentLinkLineItem = {
  variationId?: string
  name?: string
  amountCents?: number
  currency?: string
  quantity?: string
}

/**
 * Multi-line-item Payment Link. Used for cart-style checkouts where the buyer picks
 * several class sessions and we want one Square order covering all of them.
 */
export async function createSquarePaymentLinkForItems(input: {
  items: SquarePaymentLinkLineItem[]
  buyerEmail?: string
  buyerPhoneNumber?: string
  note?: string
  redirectUrl?: string
  /** Correlates Square order → Firestore booking (webhook reads order.reference_id). */
  orderReferenceId?: string
}) {
  if (!input.items || input.items.length === 0) {
    throw new Error("Payment link requires at least one line item.")
  }
  const lineItems = input.items.map((item) => {
    if (item.variationId?.trim()) {
      return {
        catalog_object_id: item.variationId.trim(),
        quantity: item.quantity || "1",
      }
    }
    const name = item.name?.trim()
    const amount = item.amountCents
    const currency = item.currency?.trim()
    if (!name || amount == null || !Number.isFinite(amount) || amount < 0 || !currency) {
      throw new Error("Ad-hoc line item requires name, amountCents, and currency.")
    }
    return {
      name,
      quantity: item.quantity || "1",
      base_price_money: {
        amount: Math.round(amount),
        currency: currency.toUpperCase(),
      },
    }
  })
  const cfg = await getSquareConfigAsync()
  return squareRequest<{ payment_link?: { id?: string; url?: string } }>("/v2/online-checkout/payment-links", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: crypto.randomUUID(),
      order: {
        location_id: cfg.locationId,
        ...(input.orderReferenceId ? { reference_id: input.orderReferenceId.slice(0, 40) } : {}),
        line_items: lineItems,
      },
      checkout_options: {
        redirect_url: input.redirectUrl || undefined,
      },
      pre_populated_data: {
        buyer_email: input.buyerEmail || undefined,
        buyer_phone_number: input.buyerPhoneNumber || undefined,
      },
      description: input.note || undefined,
    }),
  })
}

export type SquareAppointmentSegment = {
  service_variation_id?: string
  team_member_id?: string
  duration_minutes?: number
}

export type SquareBooking = {
  id?: string
  status?: string
  start_at?: string
  location_id?: string
  customer_id?: string
  customer_note?: string
  seller_note?: string
  created_at?: string
  updated_at?: string
  source?: string
  appointment_segments?: SquareAppointmentSegment[]
}

type ListSquareBookingsResponse = {
  bookings?: SquareBooking[]
  cursor?: string
}

export async function retrieveSquareBooking(bookingId: string) {
  return squareRequest<{ booking?: SquareBooking }>(`/v2/bookings/${encodeURIComponent(bookingId)}`, {
    method: "GET",
  })
}

export type SquareCustomer = {
  id?: string
  given_name?: string
  family_name?: string
  nickname?: string
  company_name?: string
  email_address?: string
  phone_number?: string
  reference_id?: string
  note?: string
  version?: number
}

function splitDisplayNameForSquare(displayName: string): { given_name: string; family_name?: string } {
  const trimmed = displayName.trim()
  if (!trimmed) return { given_name: "" }
  const parts = trimmed.split(/\s+/)
  if (parts.length === 1) return { given_name: parts[0] }
  return { given_name: parts[0], family_name: parts.slice(1).join(" ") }
}

export type UpdateSquareCustomerInput = {
  displayName?: string
  email?: string
  phone?: string
  note?: string
}

export async function updateSquareCustomer(
  customerId: string,
  input: UpdateSquareCustomerInput,
): Promise<SquareCustomer> {
  const id = customerId.trim().toUpperCase()
  if (!id) throw new Error("Square customer id is required.")

  const retrieved = await retrieveSquareCustomer(id)
  const existing = retrieved.customer
  if (!existing?.id) throw new Error("Square customer not found.")

  const customerPatch: Record<string, unknown> = {}

  if (input.displayName !== undefined) {
    const { given_name, family_name } = splitDisplayNameForSquare(input.displayName)
    if (given_name && given_name !== (existing.given_name || "").trim()) {
      customerPatch.given_name = given_name
    }
    if (family_name && family_name !== (existing.family_name || "").trim()) {
      customerPatch.family_name = family_name
    }
  }

  if (input.email !== undefined) {
    const email = input.email.trim()
    if (email && email !== (existing.email_address || "").trim()) {
      customerPatch.email_address = email
    }
  }

  if (input.phone !== undefined) {
    const phone = input.phone.trim()
    if (phone && phone !== (existing.phone_number || "").trim()) {
      customerPatch.phone_number = phone
    }
  }

  if (input.note !== undefined) {
    const note = input.note.trim()
    if (note && note !== (existing.note || "").trim()) {
      customerPatch.note = note
    }
  }

  if (Object.keys(customerPatch).length === 0) return existing

  if (existing.version !== undefined) {
    customerPatch.version = existing.version
  }

  const response = await squareRequest<{ customer?: SquareCustomer }>(
    `/v2/customers/${encodeURIComponent(id)}`,
    {
      method: "PUT",
      body: JSON.stringify(customerPatch),
    },
  )

  const updated = response.customer
  if (!updated?.id) throw new Error("Square did not return an updated customer.")
  return updated
}

export async function setSquareCustomerNote(customerId: string, note: string): Promise<void> {
  const trimmed = note.trim()
  if (!trimmed) throw new Error("Square customer note cannot be empty.")

  const id = customerId.trim().toUpperCase()
  const retrieved = await retrieveSquareCustomer(id)
  const existing = retrieved.customer
  if (!existing?.id) throw new Error("Square customer not found.")

  if (trimmed === (existing.note || "").trim()) return

  const customer: Record<string, unknown> = { note: trimmed }
  if (existing.version !== undefined) {
    customer.version = existing.version
  }

  await squareRequest<{ customer?: SquareCustomer }>(`/v2/customers/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(customer),
  })
}

export async function syncInquirySquareCustomer(input: {
  name: string
  email: string
  phone?: string
  appendixLines: string[]
}): Promise<string> {
  const normalizedEmail = input.email.trim().toLowerCase()
  if (!normalizedEmail) throw new Error("Customer email is required for Square booking.")

  const note = composeSquareCustomerNote("", input.appendixLines).trim()
  if (!note) throw new Error("Inquiry note could not be composed for Square.")

  const existing = await searchSquareCustomerByEmail(normalizedEmail)
  const existingId = existing.customers?.[0]?.id

  if (existingId) {
    const retrieved = await retrieveSquareCustomer(existingId)
    const staffNote = parseStaffNoteFromSquareNote(retrieved.customer?.note || "")
    const fullNote = composeSquareCustomerNote(staffNote, input.appendixLines).trim()
    if (!fullNote) throw new Error("Inquiry note could not be composed for Square.")
    await setSquareCustomerNote(existingId, fullNote)
    return existingId
  }

  try {
    const created = await createSquareCustomer({
      givenName: input.name,
      emailAddress: normalizedEmail,
      phoneNumber: input.phone?.trim() || undefined,
      note,
    })
    const customerId = created.customer?.id
    if (!customerId) throw new Error("Square customer could not be created.")
    return customerId
  } catch (err) {
    const retry = await searchSquareCustomerByEmail(normalizedEmail)
    const retryId = retry.customers?.[0]?.id
    if (!retryId) throw err
    const retrieved = await retrieveSquareCustomer(retryId)
    const staffNote = parseStaffNoteFromSquareNote(retrieved.customer?.note || "")
    const fullNote = composeSquareCustomerNote(staffNote, input.appendixLines).trim()
    if (!fullNote) throw err
    await setSquareCustomerNote(retryId, fullNote)
    return retryId
  }
}

export async function retrieveSquareCustomer(customerId: string) {
  return squareRequest<{ customer?: SquareCustomer }>(`/v2/customers/${encodeURIComponent(customerId)}`, {
    method: "GET",
  })
}

export async function retrieveSquareOrder(orderId: string) {
  return squareRequest<{
    order?: { id?: string; reference_id?: string; state?: string; total_money?: { amount?: bigint | number; currency?: string } }
  }>(`/v2/orders/${encodeURIComponent(orderId)}`, { method: "GET" })
}

export async function listSquareCatalogItems() {
  const items: SquareCatalogObject[] = []
  let cursor: string | undefined

  do {
    const query = new URLSearchParams({ types: "ITEM" })
    if (cursor) query.set("cursor", cursor)
    const response = await squareRequest<{ objects?: SquareCatalogObject[]; cursor?: string }>(`/v2/catalog/list?${query.toString()}`, {
      method: "GET",
    })
    items.push(...(response.objects || []))
    cursor = response.cursor || undefined
  } while (cursor)

  return items
}

type TeamMemberBookingProfile = {
  team_member_id?: string
  is_bookable?: boolean
}

type LocationBookingProfile = {
  location_id?: string
  booking_site_url?: string
  online_booking_enabled?: boolean
}

/**
 * Team members enabled for booking at the location. Used so availability can be queried per staff;
 * Square's unfiltered search often returns only one assignee per slot even when others are free.
 */
export async function listBookableTeamMemberIdsForLocation(): Promise<string[]> {
  const cfg = await getSquareConfigAsync()
  if (!cfg.locationId) return []
  const ids: string[] = []
  let cursor: string | undefined
  do {
    const params = new URLSearchParams({
      location_id: cfg.locationId,
      bookable_only: "true",
      limit: "100",
    })
    if (cursor) params.set("cursor", cursor)
    const data = await squareRequest<{
      team_member_booking_profiles?: TeamMemberBookingProfile[]
      cursor?: string
    }>(`/v2/bookings/team-member-booking-profiles?${params.toString()}`, { method: "GET" })
    for (const p of data.team_member_booking_profiles || []) {
      const id = p.team_member_id?.trim()
      if (id && p.is_bookable !== false) ids.push(id)
    }
    cursor = data.cursor || undefined
  } while (cursor)
  return [...new Set(ids)]
}

export async function getSquareBookingSiteUrlForLocation(): Promise<string | null> {
  const cfg = await getSquareConfigAsync()
  if (!cfg.locationId) return null

  let cursor: string | undefined
  do {
    const params = new URLSearchParams({ limit: "100" })
    if (cursor) params.set("cursor", cursor)
    const data = await squareRequest<{
      location_booking_profiles?: LocationBookingProfile[]
      cursor?: string
    }>(`/v2/bookings/location-booking-profiles?${params.toString()}`, { method: "GET" })

    const profile = (data.location_booking_profiles || []).find((item) => item.location_id === cfg.locationId)
    if (profile) {
      if (profile.online_booking_enabled === false) return null
      return profile.booking_site_url?.trim() || null
    }

    cursor = data.cursor || undefined
  } while (cursor)

  return null
}

export function buildSquarePublicClassDetailsUrl(input: {
  bookingSiteUrl: string
  locationId: string
  scheduleId: string
  startsAtIso: string
}): string | null {
  const bookingSiteUrl = input.bookingSiteUrl.trim()
  const locationId = input.locationId.trim()
  const scheduleId = input.scheduleId.trim()
  const startsAt = new Date(input.startsAtIso)
  if (!bookingSiteUrl || !locationId || !scheduleId || Number.isNaN(startsAt.getTime())) return null

  try {
    const parsed = new URL(bookingSiteUrl)
    const match = parsed.pathname.match(/^(\/classes\/[^/]+\/location\/[^/]+)/)
    const basePath = match ? match[1] : null
    if (!basePath) return null

    const url = new URL(`${basePath}/classDetails/${encodeURIComponent(scheduleId)}`, parsed.origin)
    url.searchParams.set("dateStart", String(Math.floor(startsAt.getTime() / 1000)))
    return url.toString()
  } catch {
    return null
  }
}

export async function retrieveSquareTeamMemberProfile(teamMemberId: string): Promise<{
  displayName: string
  givenName: string
  familyName: string
} | null> {
  const result = await squareRequest<{
    team_member?: { given_name?: string; family_name?: string }
  }>(`/v2/team-members/${teamMemberId}`, { method: "GET" })
  const tm = result.team_member
  if (!tm) return null
  const givenName = (tm.given_name || "").trim()
  const familyName = (tm.family_name || "").trim()
  const parts = [givenName, familyName].filter(Boolean)
  if (parts.length === 0) return null
  return {
    displayName: parts.join(" "),
    givenName,
    familyName,
  }
}

export async function retrieveSquareTeamMember(teamMemberId: string) {
  const profile = await retrieveSquareTeamMemberProfile(teamMemberId)
  return profile?.displayName ?? null
}

export async function listSquareBookings(input?: { startAtMin?: string; startAtMax?: string; limit?: number }) {
  const cfg = await getSquareConfigAsync()
  const bookings: SquareBooking[] = []
  let cursor: string | undefined
  do {
    const params = new URLSearchParams()
    params.set("location_id", cfg.locationId)
    params.set("start_at_min", input?.startAtMin || new Date().toISOString())
    if (input?.startAtMax) params.set("start_at_max", input.startAtMax)
    params.set("limit", String(Math.min(Math.max(input?.limit || 100, 1), 200)))
    if (cursor) params.set("cursor", cursor)
    const response = await squareRequest<ListSquareBookingsResponse>(`/v2/bookings?${params.toString()}`, {
      method: "GET",
    })
    bookings.push(...(response.bookings || []))
    cursor = response.cursor
  } while (cursor)

  return { bookings }
}
