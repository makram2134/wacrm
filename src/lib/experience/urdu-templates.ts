// ============================================================
// Urdu-script WhatsApp templates (Phase 4, feature 6).
//
// Drafts ONLY. The agent creates/edits Urdu-script template
// drafts here and later submits them to Meta by hand — this
// module never calls Meta, never edits a pending template, and
// never touches the existing `ah_vision_followup_reminder`
// template (its name is rejected outright as a guard).
//
// Only `draft` rows are editable/deletable. Marking a draft
// `submitted` records that the agent submitted it to Meta
// outside the app; `approved` / `rejected` are the outcomes the
// agent records when Meta answers.
// ============================================================

/** Meta's three template categories, stored lowercase. */
export const URDU_TEMPLATE_CATEGORIES = [
  'utility',
  'marketing',
  'authentication',
] as const

export type UrduTemplateCategory =
  (typeof URDU_TEMPLATE_CATEGORIES)[number]

export const URDU_TEMPLATE_STATUSES = [
  'draft',
  'submitted',
  'approved',
  'rejected',
] as const

export type UrduTemplateStatus = (typeof URDU_TEMPLATE_STATUSES)[number]

export function isUrduTemplateCategory(
  value: unknown,
): value is UrduTemplateCategory {
  return (
    typeof value === 'string' &&
    (URDU_TEMPLATE_CATEGORIES as readonly string[]).includes(value)
  )
}

export function isUrduTemplateStatus(
  value: unknown,
): value is UrduTemplateStatus {
  return (
    typeof value === 'string' &&
    (URDU_TEMPLATE_STATUSES as readonly string[]).includes(value)
  )
}

/** Row shape of `public.urdu_templates`. */
export interface UrduTemplate {
  id: string
  account_id: string
  name: string
  body: string
  category: UrduTemplateCategory
  status: UrduTemplateStatus
  created_at: string
  updated_at: string
}

/** Meta template-name rules: lowercase letters, digits, underscores. */
export const URDU_TEMPLATE_NAME_PATTERN = /^[a-z0-9_]+$/

/** Meta caps template names at 512 chars and bodies at 1024. */
export const URDU_TEMPLATE_NAME_MAX = 512
export const URDU_TEMPLATE_BODY_MAX = 1024

/**
 * The follow-up template that already exists at Meta. Our table
 * only holds our own drafts, but a draft carrying this name could
 * be confused with it — reject it outright.
 */
export const PROTECTED_TEMPLATE_NAME = 'ah_vision_followup_reminder'

/**
 * True when `text` contains at least one Urdu/Arabic-script
 * character (Arabic block + Arabic Supplement + presentation
 * forms). A template with no Urdu script in its body is not an
 * Urdu template — the API rejects it rather than saving a
 * Latin-only draft under this feature.
 */
export function containsUrduScript(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text)
}

export interface UrduTemplateInput {
  name?: unknown
  body?: unknown
  category?: unknown
}

export interface ValidatedUrduTemplateInput {
  name: string
  body: string
  category: UrduTemplateCategory
}

export interface UrduTemplateValidation {
  ok: boolean
  errors: string[]
  /** Present only when `ok` — the cleaned values to store. */
  value?: ValidatedUrduTemplateInput
}

/**
 * Validate a create/patch payload. Names are lowercased and
 * trimmed; the body is trimmed. Returns every problem at once
 * so the UI can show them together.
 */
export function validateUrduTemplateInput(
  input: UrduTemplateInput,
): UrduTemplateValidation {
  const errors: string[] = []

  const rawName = typeof input.name === 'string' ? input.name.trim() : ''
  const name = rawName.toLowerCase()
  if (!name) {
    errors.push('name is required')
  } else if (name.length > URDU_TEMPLATE_NAME_MAX) {
    errors.push(`name must be at most ${URDU_TEMPLATE_NAME_MAX} characters`)
  } else if (!URDU_TEMPLATE_NAME_PATTERN.test(name)) {
    errors.push('name may only contain lowercase letters, digits and _')
  } else if (name === PROTECTED_TEMPLATE_NAME) {
    errors.push(
      `${PROTECTED_TEMPLATE_NAME} is managed outside this feature and cannot be recreated here`,
    )
  }

  const body = typeof input.body === 'string' ? input.body.trim() : ''
  if (!body) {
    errors.push('body is required')
  } else if (body.length > URDU_TEMPLATE_BODY_MAX) {
    errors.push(`body must be at most ${URDU_TEMPLATE_BODY_MAX} characters`)
  } else if (!containsUrduScript(body)) {
    errors.push('body must contain Urdu script')
  }

  let category: UrduTemplateCategory = 'utility'
  if (input.category !== undefined) {
    if (!isUrduTemplateCategory(input.category)) {
      errors.push(
        `category must be one of ${URDU_TEMPLATE_CATEGORIES.join(', ')}`,
      )
    } else {
      category = input.category
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, errors: [], value: { name, body, category } }
}

/** Only drafts may be edited — submitted/approved/rejected rows are history. */
export function canEditUrduTemplate(status: UrduTemplateStatus): boolean {
  return status === 'draft'
}

/** Only drafts may be deleted. */
export function canDeleteUrduTemplate(status: UrduTemplateStatus): boolean {
  return status === 'draft'
}

/**
 * Only a draft can be marked `submitted` (the agent submitted it
 * to Meta by hand). There is no path back to `draft` — a
 * resubmission is a new draft.
 */
export function canMarkUrduTemplateSubmitted(
  status: UrduTemplateStatus,
): boolean {
  return status === 'draft'
}
