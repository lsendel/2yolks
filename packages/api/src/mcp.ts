// 2yolks admin MCP: JSON-RPC tools for agent-driven content work
// (recipes, blog posts, publishing), modelled on the directory MCP
// (lsendel/directory packages/api/src/mcp/handler.ts).
//
// Auth: Bearer token, hash-compared against configured secrets.
//   ADMIN_MCP_API_KEY  -> role 'admin'   (shared directory admin bearer)
//   MCP_NAMED_KEYS     -> JSON array [{name, key, role}] for per-agent keys
//   MCP_READ_KEY       -> role 'viewer'  (read-only)
// Roles: viewer < editor < admin. Fail closed: with no keys configured the
// endpoint answers 503 MCP_NOT_CONFIGURED; a missing/invalid token gets 401.
//
// Write rules: draft-first; publish requires a rights-cleared source for
// recipes; unpublish instead of delete (nothing is ever removed); every write
// and every auth denial lands in mcp_audit.
import { Hono } from 'hono';
import type { Context } from 'hono';
import { parseFieldsArg, requestedFormat, shapeToolText } from './mcp-toon';
import {
  getCountry,
  localesFor,
  recipePathFor,
  slugify,
  validateRecipeSubmission,
  SLUG_PATTERN,
  checkAllergens,
  checkStructuredTranslation,
  checkTranslation,
  ingredientText,
  invalidDurationTokens,
  isStructured,
  parseCategoryField,
  parseTimeFields,
  RECIPE_CATEGORY_SLUGS,
  unitInfo,
  unknownRefs,
} from '@2yolks/contracts';
import type { IngredientEntry, StructuredIngredient } from '@2yolks/contracts';
import { MAX_IMAGE_BASE64, MAX_IMAGE_BYTES, decodeBase64, validateImage } from './imageValidation';
import { translateStructuredRecipeWithGemini } from './aiRecipe';
import { sendAuthorReviewNotice } from './account';
import type { MailEnv } from './email';

export type McpBindings = MailEnv & {
  DB: D1Database;
  /** R2 bucket for rights-tracked recipe images (migration 0004). Unset =
   * recipes.set_image answers 503 and /img/recipe/* 404s. */
  IMAGES?: R2Bucket;
  ADMIN_MCP_API_KEY?: string;
  MCP_READ_KEY?: string;
  MCP_NAMED_KEYS?: string;
  /** Dedicated Sam editor credential; does not replace the legacy named array. */
  SAM_TELESCO_MCP_KEY?: string;
  GEMINI_API_KEY?: string;
  CANONICAL_ORIGIN?: string;
  // Fail-closed gate for translations.mark_reviewed. The human-vs-agent
  // translation publication policy is unresolved, so review stays disabled
  // until that policy decision enables it explicitly.
  MCP_TRANSLATION_REVIEW?: string;
};

type Role = 'viewer' | 'editor' | 'admin';
const ROLE_RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2 };

type NamedKey = { name: string; key: string; role: Role };

type AuthResult =
  | { ok: true; role: Role; actor: string; declared: string | null }
  | { ok: false; status: number; body: Record<string, unknown> };

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function tokenMatches(presented: string, configured: string): Promise<boolean> {
  // Compare hashes so comparison length never leaks the secret's length.
  return (await sha256(presented)) === (await sha256(configured));
}

function parseNamedKeys(raw: string | undefined): NamedKey[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: NamedKey[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const it = item as Record<string, unknown>;
      const role = it['role'];
      if (
        typeof it['name'] === 'string' &&
        typeof it['key'] === 'string' &&
        it['key'].length >= 16 &&
        (role === 'viewer' || role === 'editor' || role === 'admin')
      ) {
        out.push({ name: it['name'], key: it['key'], role });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function recordAudit(
  db: D1Database,
  entry: { actor: string; role: string; tool: string; entityId?: string | null; details?: unknown },
): Promise<void> {
  await db
    .prepare('INSERT INTO mcp_audit (actor, role, tool, entity_id, details_json) VALUES (?, ?, ?, ?, ?)')
    .bind(entry.actor, entry.role, entry.tool, entry.entityId ?? null, JSON.stringify(entry.details ?? {}))
    .run();
}

async function tryAudit(
  db: D1Database,
  entry: { actor: string; role: string; tool: string; entityId?: string | null; details?: unknown },
): Promise<void> {
  try {
    await recordAudit(db, entry);
  } catch {
    // Best-effort only (auth denials must still answer 401 even before the
    // 0002 migration is applied).
  }
}

async function resolveAuth(c: Context<{ Bindings: McpBindings }>): Promise<AuthResult> {
  const env = c.env;
  const namedKeys = parseNamedKeys(env.MCP_NAMED_KEYS);
  // Keep existing operators intact. Missing/short dedicated keys fail closed.
  const samKey = env.SAM_TELESCO_MCP_KEY?.trim();
  if (samKey && samKey.length >= 32) {
    namedKeys.push({
      name: 'sam-telesco-2yolks-pilot-20261125',
      key: samKey,
      role: 'editor',
    });
  }
  const configured =
    (env.ADMIN_MCP_API_KEY?.trim().length ?? 0) > 0 ||
    (env.MCP_READ_KEY?.trim().length ?? 0) > 0 ||
    namedKeys.length > 0;
  if (!configured) {
    return {
      ok: false,
      status: 503,
      body: {
        error: 'MCP_NOT_CONFIGURED',
        message: 'MCP authentication keys are not configured on this worker',
      },
    };
  }
  const header = c.req.header('authorization')?.trim() ?? '';
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  // Actor identity derives only from the authenticated key. X-MCP-Caller is
  // an untrusted attribution hint, recorded as declared_caller, never actor.
  const declared = c.req.header('x-mcp-caller')?.trim() || null;
  if (!token) {
    await tryAudit(env.DB, { actor: declared ?? 'unauthenticated', role: 'none', tool: 'auth', details: { reason: 'missing token' } });
    return {
      ok: false,
      status: 401,
      body: { error: 'unauthorized', message: 'Authorization: Bearer <token> is required' },
    };
  }
  if (env.ADMIN_MCP_API_KEY && (await tokenMatches(token, env.ADMIN_MCP_API_KEY))) {
    return { ok: true, role: 'admin', actor: 'shared-admin-key', declared };
  }
  if (env.MCP_READ_KEY && (await tokenMatches(token, env.MCP_READ_KEY))) {
    return { ok: true, role: 'viewer', actor: 'shared-read-key', declared };
  }
  for (const nk of namedKeys) {
    if (await tokenMatches(token, nk.key)) {
      return { ok: true, role: nk.role, actor: nk.name, declared };
    }
  }
  await tryAudit(env.DB, { actor: declared ?? 'unauthenticated', role: 'none', tool: 'auth', details: { reason: 'invalid token' } });
  return {
    ok: false,
    status: 401,
    body: { error: 'unauthorized', message: 'Invalid Bearer token' },
  };
}

function auditStmt(ctx: CallCtx, tool: string, entityId: string | null, details?: Record<string, unknown>) {
  return ctx.db
    .prepare('INSERT INTO mcp_audit (actor, role, tool, entity_id, details_json) VALUES (?, ?, ?, ?, ?)')
    .bind(
      ctx.actor,
      ctx.role,
      tool,
      entityId,
      JSON.stringify({ ...(details ?? {}), ...(ctx.declaredCaller ? { declared_caller: ctx.declaredCaller } : {}) }),
    );
}

// --- Tool catalog -----------------------------------------------------------

type ToolDef = {
  name: string;
  description: string;
  role: Role; // minimum role
  inputSchema: Record<string, unknown>;
};

const TOOLS: ToolDef[] = [
  {
    name: 'recipes.list',
    description: 'List recipe locales with source provenance. Optional filters: country, lang, status, submitted (true = user submissions waiting for review).',
    role: 'viewer',
    inputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string' },
        lang: { type: 'string' },
        status: { type: 'string', enum: ['draft', 'published', 'rejected'] },
        submitted: { type: 'boolean' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'recipes.get',
    description: 'Get one recipe with all locales and its source. Args: id.',
    role: 'viewer',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'sources.list',
    description: 'List content sources with license and rights-clearance status.',
    role: 'viewer',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'search.gap_logs',
    description: 'List recent zero-result search queries logged from discovery index searches. Args: limit (optional, max 100).',
    role: 'viewer',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number' } },
    },
  },
  {
    name: 'recipes.create_draft',
    description:
      'Create a recipe draft (source + locales). Same validation as public submissions: ingredients may be strings or structured {ref, qty, qtyEnd?, unit?, name, note?} objects, exactly one original locale per submission, translations carry translationOf/translationMethod and pass the QA gate at creation. Optional recipe-level fields (migration 0004): prepMinutes/cookMinutes/restMinutes/totalMinutes (integers, total stored explicitly, never summed), baseServings (numeric base yield), category (dish-type slug, see contracts RECIPE_CATEGORY_SLUGS). Steps may carry {d:Nm} duration tokens (1-1440 minutes) that render localized and drive the cook-mode timer. The source is created uncleared, so the recipe cannot be served or published until sources.clear_rights. Executes only with confirmed: true; otherwise validates as a dry run.',
    role: 'editor',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'object' },
        originCountry: { type: 'string' },
        locales: { type: 'array' },
        category: {
          type: 'string',
          enum: RECIPE_CATEGORY_SLUGS as unknown as string[],
          description: 'Primary dish-type category slug',
        },
      },
      required: ['source', 'locales'],
    },
  },
  {
    name: 'recipes.update_draft',
    description:
      'Update title/intro/ingredients/steps of draft locales. Args: id, locales: [{country, lang, ...fields}]. Published locales are not editable; unpublish first. Translation provenance is fixed at creation; any edit to a translation clears its review stamp. Also updates recipe-level fields independently of locale state: prepMinutes/cookMinutes/restMinutes/totalMinutes, baseServings, category (null clears a field).',
    role: 'editor',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, locales: { type: 'array' } },
      required: ['id', 'locales'],
    },
  },
  {
    name: 'recipes.add_locale',
    description:
      "Add one draft locale to an existing recipe. Added locales are translations: translationOf ('country/lang' of the original locale) and translationMethod (human|machine) are required, and the translation QA gate runs against the stored source at creation. Ingredients may be strings or structured objects; step {i:ref} tokens must resolve.",
    role: 'editor',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, locale: { type: 'object' } },
      required: ['id', 'locale'],
    },
  },
  {
    name: 'recipes.translate_locale',
    description:
      "Translate a recipe's original locale into a target country/lang draft using Gemini 3.8 Flash + deterministic QA gate (numbers, structured ingredient refs/quantities, tokens, allergens). Args: id, country, lang, slug? (optional). Dry-runs unless confirmed: true.",
    role: 'editor',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, country: { type: 'string' }, lang: { type: 'string' }, slug: { type: 'string' } },
      required: ['id', 'country', 'lang'],
    },
  },
  {
    name: 'translations.mark_reviewed',
    description:
      'Stamp a translated draft locale as reviewed after re-running the QA gate against its stored source row (source must be published). Requires confirmed: true and a note; the server stamps time + authenticated reviewer, never caller content. Disabled unless the deployment enables translation review.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        country: { type: 'string' },
        lang: { type: 'string' },
        confirmed: { type: 'boolean' },
        note: { type: 'string' },
      },
      required: ['id', 'country', 'lang', 'confirmed', 'note'],
    },
  },
  {
    name: 'recipes.publish',
    description:
      'Publish draft locales of a recipe. Requires the source to be rights-cleared. Args: id, optional country+lang to publish one locale, optional approvePhoto (boolean, default false — pending contributor cover photos are never auto-published unless explicitly approved).',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, country: { type: 'string' }, lang: { type: 'string' }, approvePhoto: { type: 'boolean' } },
      required: ['id'],
    },
  },
  {
    name: 'recipes.get_draft_photo',
    description:
      'Admin-only: fetch the pending private cover photo attached to a submitted user draft (metadata + base64 bytes) for visual review.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'recipes.moderate_draft_photo',
    description:
      'Admin-only: approve or reject the pending cover photo attached to a submitted user recipe draft. Requires confirmed: true (dry-run otherwise). Approving copies the image into public recipe_images (style "photo", credited to the contributor) and removes the private draft copy.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, decision: { type: 'string', enum: ['approve', 'reject'] }, confirmed: { type: 'boolean' } },
      required: ['id', 'decision'],
    },
  },
  {
    name: 'recipes.request_changes',
    description:
      'Admin-only: return a submitted user recipe draft to the author with a note asking for changes. Clears submitted_at and attested_at so edits require fresh permission confirmation before resending, audits, and sends a budgeted author email notice. Requires confirmed: true (dry-run otherwise).',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, note: { type: 'string' }, confirmed: { type: 'boolean' } },
      required: ['id', 'note'],
    },
  },
  {
    name: 'recipes.decline',
    description:
      'Admin-only: decline a submitted user recipe with a written reason. Marks draft locales rejected, rejects and deletes any pending private cover photo, keeps the entry visible to the author so they can make a fresh copy, audits, and sends a budgeted author email notice. Requires confirmed: true (dry-run otherwise).',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, reason: { type: 'string' }, confirmed: { type: 'boolean' } },
      required: ['id', 'reason'],
    },
  },
  {
    name: 'recipes.unpublish',
    description: 'Return published locales to draft (hidden, never deleted). Args: id, optional country+lang.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, country: { type: 'string' }, lang: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'recipes.list_test_reports',
    description:
      'List community kitchen-test reports (the community-tested queue). Args: optional status (pending|approved|rejected, default pending). Returns report id, recipe id + published title, cook display name, note and created_at.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string' } },
    },
  },
  {
    name: 'recipes.moderate_test_report',
    description:
      'Approve or reject a community kitchen-test report. Args: id (report id), decision (approve|reject), publishPhoto? (boolean, default true when report has photo), promoteAsHero? (boolean, default true when recipe lacks a cleared hero). Executes only with confirmed: true; otherwise validates as a dry run. On approve the recipe is stamped tested_at = the report creation time and tested_by = the cook\'s display name, only while tested_at is still empty - the first approved report wins, later approvals only corroborate. Rejection hides the report and never promotes any photo; nothing is deleted.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        decision: { type: 'string' },
        publishPhoto: { type: 'boolean' },
        promoteAsHero: { type: 'boolean' },
      },
      required: ['id', 'decision'],
    },
  },
  {
    name: 'sources.update',
    description: 'Update a source name/url/license/notes. Args: id plus fields to change.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        url: { type: 'string' },
        license: { type: 'string' },
        notes: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'recipes.set_credit',
    description:
      "Admin-only, curated recipes only: set the public credit name (recipes.author_name; the /cooks slug is derived from it) and/or run a guarded literal text replace (intro of every locale incl. published, and the name of the recipe's source) for an explicit id list (max 100). Args: ids[], authorName?, replace? {from,to}, op? ('apply' default | 'restore'), snapshot (restore only). Refuses user-owned recipes, unknown ids, and sources shared with recipes outside the id list. Dry-runs unless confirmed: true; both the dry run and the live call return a `snapshot` of the exact previous values, and the audit row stores it, so op:'restore' with that snapshot rolls the change back. Nothing is deleted, no locale changes status, and translation review stamps are untouched (a credit-name edit does not change translated content).",
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' } },
        authorName: { type: 'string' },
        replace: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } },
        op: { type: 'string', enum: ['apply', 'restore'] },
        snapshot: { type: 'object' },
        confirmed: { type: 'boolean' },
      },
      required: ['ids'],
    },
  },
  {
    name: 'sources.clear_rights',
    description:
      'Mark a source rights-reviewed (sets cleared_at), which allows dependent recipes to publish. Requires confirmed: true and a notes reason.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, confirmed: { type: 'boolean' }, notes: { type: 'string' } },
      required: ['id', 'confirmed'],
    },
  },
  {
    name: 'recipes.set_image',
    description:
      'Attach a rights-tracked image to a recipe: hero (default) or one step (kind + stepIndex). Binary upload only via imageBase64 - jpeg/png/webp, max ~3MB, 4096px and 16MP. Container-level structural validation: full JPEG marker walk to a terminal EOI, PNG chunk CRCs plus exact scanline verification of the inflated stream, exact WebP RIFF length - truncation, CRC corruption, trailing polyglot bytes, decompression bombs and oversize are rejected. Not detected: JPEG/WebP compressed-bitstream corruption that preserves container structure (no pixel decode in this runtime; images serve with nosniff as the backstop). No SVG, no URL fetching. Provenance metadata required: sourceName, sourceUrl (https://), license, and style (photo|illustration|graphic) as the honest-imagery label. Provenance is NOT clearance: the call must also carry rightsConfirmed: true, asserting the license was actually verified to permit this use; that assertion scopes to this one asset and clears nothing else. The image is stamped cleared_at and served at /img/recipe/<image_id> only while cleared AND the recipe has a published, rights-cleared locale. A new hero replaces the current hero (nothing is deleted; latest wins) and updates recipes.image_key. Executes only with confirmed: true; otherwise validates as a dry run.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        kind: { type: 'string' },
        stepIndex: { type: 'number' },
        imageBase64: { type: 'string' },
        sourceName: { type: 'string' },
        sourceUrl: { type: 'string' },
        license: { type: 'string' },
        style: { type: 'string' },
        rightsConfirmed: { type: 'boolean' },
      },
      required: ['id', 'imageBase64', 'sourceName', 'sourceUrl', 'license', 'style', 'rightsConfirmed'],
    },
  },
  {
    name: 'blog.list',
    description: 'List blog post locales. Optional filters: country, lang, status.',
    role: 'viewer',
    inputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string' },
        lang: { type: 'string' },
        status: { type: 'string', enum: ['draft', 'published', 'rejected'] },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'blog.get',
    description: 'Get one blog post with all locales. Args: id.',
    role: 'viewer',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'blog.create_draft',
    description:
      'Create a blog post draft. Args: author, locales: [{country, lang, title, body, slug?, excerpt?}]. Body is Markdown.',
    role: 'editor',
    inputSchema: {
      type: 'object',
      properties: { author: { type: 'string' }, locales: { type: 'array' } },
      required: ['author', 'locales'],
    },
  },
  {
    name: 'blog.update_draft',
    description:
      'Update title/excerpt/body of draft blog locales. Args: id, locales: [{country, lang, ...fields}].',
    role: 'editor',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, locales: { type: 'array' } },
      required: ['id', 'locales'],
    },
  },
  {
    name: 'blog.publish',
    description:
      'Publish draft blog locales. Blogs carry no source row, so publish needs confirmed: true and a review note (who vetted the post). Args: id, optional country+lang.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        country: { type: 'string' },
        lang: { type: 'string' },
        confirmed: { type: 'boolean' },
        review: { type: 'string' },
      },
      required: ['id', 'confirmed', 'review'],
    },
  },
  {
    name: 'blog.unpublish',
    description: 'Return published blog locales to draft (hidden, never deleted). Args: id, optional country+lang.',
    role: 'admin',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, country: { type: 'string' }, lang: { type: 'string' } },
      required: ['id'],
    },
  },
];

const MAX_LEN = { title: 200, intro: 2000, item: 500, excerpt: 500, body: 20000, author: 100 };
const MAX_LOCALES = 12;
const MAX_BODY_BYTES = 262_144;

const REF_PATTERN = /^[a-z0-9-]{1,40}$/;
// Mirrors the contracts MAX_LEN.item cap for ingredient/step entries.
const MAX_ITEM = 1000;

// Ingredients validation mirrors the shared contract's acceptance rules
// (validateRecipeSubmission) so the MCP never rejects contract-valid content,
// then canonicalizes structured objects down to the contract's fields before
// storage so caller content cannot smuggle extra keys into ingredients_json.
function canonicalizeIngredients(v: unknown): { ok: true; entries: IngredientEntry[] } | { ok: false; error: string } {
  if (!Array.isArray(v) || v.length === 0 || v.length > 50) {
    return { ok: false, error: 'ingredients must be an array of 1-50 entries' };
  }
  const entries: IngredientEntry[] = [];
  for (const entry of v as unknown[]) {
    if (typeof entry === 'string') {
      if (entry.length === 0 || entry.length > MAX_ITEM) return { ok: false, error: 'ingredient strings must be 1-1000 chars' };
      entries.push(entry);
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry) || !isStructured(entry)) {
      return { ok: false, error: 'ingredient entries must be strings or {ref, qty, qtyEnd?, unit?, name, note?} objects' };
    }
    if (entry.name.length === 0 || entry.name.length > MAX_ITEM) return { ok: false, error: 'ingredient name must be 1-1000 chars' };
    if (typeof entry.qty === 'number' && (!Number.isFinite(entry.qty) || entry.qty <= 0 || entry.qty > 1e6)) {
      return { ok: false, error: 'ingredient qty must be a finite number in (0, 1e6]' };
    }
    const qtyEnd = entry.qtyEnd;
    if (qtyEnd !== undefined && qtyEnd !== null) {
      if (typeof qtyEnd !== 'number' || !Number.isFinite(qtyEnd) || qtyEnd <= 0 || qtyEnd > 1e6) {
        return { ok: false, error: 'ingredient qtyEnd must be null or a finite number in (0, 1e6]' };
      }
      if (typeof entry.qty === 'number' && qtyEnd < entry.qty) return { ok: false, error: 'ingredient qtyEnd must be >= qty' };
    }
    if (entry.unit !== undefined && entry.unit !== '' && unitInfo(entry.unit) === undefined && entry.qty !== null && !/^[a-z]+$/.test(entry.unit)) {
      return { ok: false, error: `unknown unit: ${entry.unit}` };
    }
    const note = entry.note;
    if (note !== undefined && (typeof note !== 'string' || note.length > MAX_ITEM)) {
      return { ok: false, error: 'ingredient note must be a string of at most 1000 chars' };
    }
    const canonical: StructuredIngredient = { ref: entry.ref, qty: entry.qty, name: entry.name };
    if (qtyEnd !== undefined) canonical.qtyEnd = qtyEnd;
    if (entry.unit !== undefined) canonical.unit = entry.unit;
    if (note !== undefined) canonical.note = note;
    entries.push(canonical);
  }
  return { ok: true, entries };
}

function validateStepsArray(v: unknown): { ok: true; steps: string[] } | { ok: false; error: string } {
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string' && (x as string).length > 0 && (x as string).length <= MAX_ITEM)) {
    return { ok: false, error: 'steps must be a non-empty string array (1-1000 chars each)' };
  }
  return { ok: true, steps: v as string[] };
}

// Steps reference structured ingredient amounts by {i:ref} token; every
// referenced ref must exist so numbers cannot drift from the ingredient list.
function validateStepTokens(steps: string[], entries: IngredientEntry[]): string | null {
  const structured = entries.filter((e): e is StructuredIngredient => typeof e !== 'string');
  for (const step of steps) {
    const missing = unknownRefs(step, structured);
    if (missing.length) {
      return `steps reference unknown ingredient refs: ${[...new Set(missing)].join(', ')}`;
    }
    const badDurations = invalidDurationTokens(step);
    if (badDurations.length) {
      return `steps carry invalid duration tokens: ${[...new Set(badDurations)].join(', ')} (use {d:Nm} with 1-1440 minutes)`;
    }
  }
  return null;
}

// The deterministic translation gate, shared by recipes.add_locale (at
// creation) and translations.mark_reviewed (re-verified against the stored
// source row): step numbers/tokens, structured quantity equality, allergen
// terms, and step-token resolution.
function translationGateProblems(source: { ingredients: IngredientEntry[]; steps: string[] }, target: { ingredients: IngredientEntry[]; steps: string[] }): string[] {
  const problems: string[] = [];
  problems.push(...checkTranslation({ steps: source.steps }, { steps: target.steps }).problems);
  problems.push(...checkStructuredTranslation(source.ingredients, target.ingredients).problems);
  problems.push(...checkAllergens(ingredientText(source.ingredients), ingredientText(target.ingredients)).problems);
  const tokenErr = validateStepTokens(target.steps, target.ingredients);
  if (tokenErr) problems.push(tokenErr);
  return problems;
}

// translation_reviewed_at/_by/_kind are server-stamped by
// translations.mark_reviewed, never accepted from caller content.
function rejectCallerReviewFields(l: Record<string, unknown>): string | null {
  for (const k of ['translation_reviewed_at', 'translationReviewedAt', 'translation_reviewed_by', 'translationReviewedBy', 'translation_reviewer_kind', 'translationReviewerKind']) {
    if (l[k] !== undefined) return `${k} is server-stamped by translations.mark_reviewed, never accepted from content`;
  }
  return null;
}

function readProvenance(l: Record<string, unknown>): { of?: string; method?: string } {
  const of = l['translationOf'] ?? l['translation_of'];
  const method = l['translationMethod'] ?? l['translation_method'];
  return {
    of: typeof of === 'string' ? of : undefined,
    method: typeof method === 'string' ? method : undefined,
  };
}

// --- Image validation (shared in ./imageValidation) --------------------------
const IMAGE_STYLES = new Set(['photo', 'illustration', 'graphic']);

async function callRecipesSetImage(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  if (!id) return { status: 400, data: { error: 'id required' } };
  const kind = args['kind'] === undefined ? 'hero' : args['kind'];
  if (kind !== 'hero' && kind !== 'step') return { status: 400, data: { error: "kind must be 'hero' or 'step'" } };
  if (!ctx.images) return { status: 503, data: { error: 'image storage is not configured on this worker' } };
  const recipe = await ctx.db.prepare('SELECT id FROM recipes WHERE id = ?').bind(id).first();
  if (!recipe) return { status: 404, data: { error: 'recipe not found', id } };

  let stepIndex: number | null = null;
  if (kind === 'step') {
    const v = args['stepIndex'] ?? args['step_index'];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 199) {
      return { status: 400, data: { error: 'stepIndex must be an integer 0-199 for step images' } };
    }
    const rows = await ctx.db.prepare('SELECT steps_json FROM recipe_locales WHERE recipe_id = ?').bind(id).all<{ steps_json: string }>();
    const maxSteps = Math.max(
      0,
      ...rows.results.map((r) => {
        try {
          const parsed: unknown = JSON.parse(r.steps_json);
          return Array.isArray(parsed) ? parsed.length : 0;
        } catch {
          return 0;
        }
      }),
    );
    if (v >= maxSteps) {
      return { status: 400, data: { error: 'stepIndex out of range for this recipe', stepIndex: v, steps: maxSteps } };
    }
    stepIndex = v;
  }

  const b64 = args['imageBase64'] ?? args['image_base64'];
  if (typeof b64 !== 'string' || b64.length === 0) return { status: 400, data: { error: 'imageBase64 (base64 image bytes) required' } };
  if (b64.length > MAX_IMAGE_BASE64) return { status: 400, data: { error: 'image too large', max_base64_chars: MAX_IMAGE_BASE64 } };
  const bytes = decodeBase64(b64);
  if (!bytes || bytes.length === 0) return { status: 400, data: { error: 'imageBase64 is not valid base64' } };
  if (bytes.length > MAX_IMAGE_BYTES) return { status: 400, data: { error: 'image too large', max_bytes: MAX_IMAGE_BYTES } };
  const info = await validateImage(bytes);
  if (!info) {
    return {
      status: 400,
      data: {
        error:
          'unsupported or unreadable image: a well-formed jpeg/png/webp within 4096px and 16MP is required; the file must parse end-to-end as its type (truncated, malformed, CRC-bad, oversized and trailing-byte polyglot files are rejected); SVG and other unverifiable types are rejected',
      },
    };
  }

  // Rights metadata is mandatory, mirroring the text-source model. The
  // honesty label (style) is part of the record, not decoration.
  const sourceName = str(args['sourceName'] ?? args['source_name'], 200);
  const sourceUrl = str(args['sourceUrl'] ?? args['source_url'], 2000);
  const license = str(args['license'], 100);
  const style = str(args['style'], 20);
  if (!sourceName || !sourceUrl || !(sourceUrl.startsWith('https://') || sourceUrl.startsWith('internal:')) || !license) {
    return { status: 400, data: { error: 'image rights metadata required: sourceName, sourceUrl (https://), license' } };
  }
  if (!style || !IMAGE_STYLES.has(style)) {
    return { status: 400, data: { error: "style must be 'photo', 'illustration' or 'graphic'" } };
  }
  // Provenance metadata records where the image came from; it is NOT
  // clearance. Serving additionally requires this explicit assertion that
  // someone verified the license permits this use. The assertion scopes to
  // this single asset: it clears no other image and not the recipe's text
  // source. The stamp (cleared_at) is what the public route gates on.
  const rightsConfirmed = args['rightsConfirmed'] ?? args['rights_confirmed'];
  if (rightsConfirmed !== true) {
    return {
      status: 400,
      data: {
        error:
          'rightsConfirmed: true required - provenance metadata is not clearance; assert that the license was actually verified to permit serving this image',
      },
    };
  }

  if (ctx.dryRun) {
    return {
      status: 200,
      data: { dry_run: true, ok: true, kind, step_index: stepIndex, mime: info.mime, bytes: bytes.length, width: info.width, height: info.height, style },
    };
  }

  const imageId = newId();
  const r2Key = `recipes/${id}/${imageId}.${info.ext}`;
  // Bytes first, then the row + audit in one batch: a failed write never
  // leaves a served row pointing at missing bytes. A leftover object after a
  // failed batch is unreferenced and never served.
  await ctx.images.put(r2Key, bytes, { httpMetadata: { contentType: info.mime } });
  const stmts = [
    ctx.db
      .prepare(
        'INSERT INTO recipe_images (id, recipe_id, kind, step_index, r2_key, mime, bytes, width, height, style, source_name, source_url, license, cleared_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))',
      )
      .bind(imageId, id, kind, stepIndex, r2Key, info.mime, bytes.length, info.width, info.height, style, sourceName, sourceUrl, license),
    // A new hero becomes the recipe's current hero; older rows stay (nothing
    // is deleted) and the latest hero wins at render.
    ...(kind === 'hero' ? [ctx.db.prepare('UPDATE recipes SET image_key = ? WHERE id = ?').bind(r2Key, id)] : []),
    auditStmt(ctx, 'recipes.set_image', imageId, { recipe_id: id, kind, step_index: stepIndex, bytes: bytes.length, style }),
  ];
  try {
    await ctx.db.batch(stmts);
  } catch {
    return { status: 500, data: { error: 'image write failed after upload; the bytes are unreferenced and nothing was recorded - safe to retry' } };
  }
  return {
    status: 201,
    data: {
      image_id: imageId,
      recipe_id: id,
      kind,
      step_index: stepIndex,
      r2_key: r2Key,
      mime: info.mime,
      bytes: bytes.length,
      width: info.width,
      height: info.height,
      style,
      url_path: `/img/recipe/${imageId}`,
      note: 'served publicly only while rights-cleared (cleared_at) and the recipe has a published, rights-cleared locale; edge/browser caches may keep it up to 5 minutes after unpublish',
    },
  };
}

// --- Helpers ----------------------------------------------------------------

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function toolText(id: unknown, data: unknown, isError = false, shape?: { format: 'json' | 'toon'; fields?: string[] }) {
  const text = shape
    ? shapeToolText(data, shape.format, shape.fields)
    : JSON.stringify(data, null, 2);
  return rpcResult(id, {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  });
}

function newId(): string {
  return crypto.randomUUID().slice(0, 8).toLowerCase();
}

/** Frozen-map guard (migration 0005): a slug that ever served publicly stays
 * reserved for that recipe permanently - never updated, never deleted, and
 * never claimable by another recipe. Returns the reserving recipe id when a
 * different recipe holds it, else null. */
async function slugReservedByOther(ctx: CallCtx, country: string, lang: string, slug: string, recipeId: string): Promise<string | null> {
  const row = await ctx.db
    .prepare('SELECT recipe_id FROM recipe_slug_aliases WHERE country = ? AND lang = ? AND slug = ?')
    .bind(country, lang, slug)
    .first<{ recipe_id: string }>();
  return row && row.recipe_id !== recipeId ? row.recipe_id : null;
}

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
}

function limitArg(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : 100;
  return Math.min(Math.max(n, 1), 500);
}

// --- Tool handlers ------------------------------------------------------------
// Each returns { status, data }; data is an error body when status >= 400.

type CallCtx = {
  db: D1Database;
  role: Role;
  actor: string;
  declaredCaller?: string | null;
  dryRun?: boolean;
  translationReviewEnabled?: boolean;
  images?: R2Bucket;
  geminiApiKey?: string;
  mailEnv?: MailEnv & { CANONICAL_ORIGIN?: string };
};
type CallResult = { status: number; data: unknown };


// --- Private user drafts ------------------------------------------------------
// Recipes created through public accounts (recipes.owner_user_id) are private
// until an admin publishes them. Non-admin keys (viewer/editor) never see them.
// Admin sees only SUBMITTED ones (the review queue), never unsubmitted drafts.
// Same rule everywhere: a recipe is private when it has an owner, none of its
// locales is published, and (role is not admin OR it was not submitted).
function privateRecipeSql(alias: string, role: Role): string {
  return `(${alias}.owner_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM recipe_locales pq WHERE pq.recipe_id = ${alias}.id AND pq.status = 'published') AND (${role === 'admin' ? '0' : '1'} = 1 OR ${alias}.submitted_at IS NULL))`;
}

const RECIPE_ID_TOOLS = new Set([
  'recipes.get',
  'recipes.update_draft',
  'recipes.add_locale',
  'recipes.translate_locale',
  'translations.mark_reviewed',
  'recipes.publish',
  'recipes.request_changes',
  'recipes.decline',
  'recipes.unpublish',
  'recipes.set_image',
  'recipes.get_draft_photo',
  'recipes.moderate_draft_photo',
]);
const SOURCE_ID_TOOLS = new Set(['sources.update', 'sources.clear_rights']);

/** True when the call targets a private user recipe/source the caller may not touch. Answered as plain not-found. */
async function targetsPrivateUserDraft(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<boolean> {
  const id = str(args['id'], 64);
  if (!id) return false;
  if (RECIPE_ID_TOOLS.has(name)) {
    const row = await ctx.db.prepare(`SELECT 1 AS x FROM recipes r WHERE r.id = ? AND ${privateRecipeSql('r', ctx.role)}`).bind(id).first();
    return !!row;
  }
  if (SOURCE_ID_TOOLS.has(name)) {
    const row = await ctx.db.prepare(`SELECT 1 AS x FROM recipes r WHERE r.source_id = ? AND ${privateRecipeSql('r', ctx.role)} LIMIT 1`).bind(id).first();
    return !!row;
  }
  return false;
}

async function callRecipesList(db: D1Database, role: Role, args: Record<string, unknown>): Promise<CallResult> {
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const col of ['country', 'lang', 'status'] as const) {
    const v = args[col];
    if (typeof v === 'string' && v) {
      conds.push(`rl.${col} = ?`);
      params.push(v);
    }
  }
  if (args['submitted'] === true) conds.push('r.submitted_at IS NOT NULL');
  conds.push(`NOT ${privateRecipeSql('r', role)}`);
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const photoSel = role === 'admin'
    ? ", EXISTS (SELECT 1 FROM draft_photos dp WHERE dp.recipe_id = r.id AND dp.status = 'pending') AS has_draft_photo"
    : '';
  const rows = await db
    .prepare(
      `SELECT rl.recipe_id AS id, rl.country, rl.lang, rl.slug, rl.title, rl.status,
              r.submitted_at, r.attested_at, r.review_status, r.owner_user_id IS NOT NULL AS user_submitted,
              r.origin_country, s.id AS source_id, s.name AS source_name, s.license,
              s.cleared_at IS NOT NULL AS source_cleared${photoSel}
       FROM recipe_locales rl
       JOIN recipes r ON r.id = rl.recipe_id
       JOIN sources s ON s.id = r.source_id
       ${where} ORDER BY rl.country, rl.lang, rl.slug LIMIT ?`,
    )
    .bind(...params, limitArg(args['limit']))
    .all();
  return { status: 200, data: { recipes: rows.results } };
}

async function callRecipesGet(db: D1Database, role: Role, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  if (!id) return { status: 400, data: { error: 'id required' } };
  const recipe = await db.prepare('SELECT * FROM recipes WHERE id = ?').bind(id).first();
  if (!recipe) return { status: 404, data: { error: 'recipe not found', id } };
  delete (recipe as Record<string, unknown>)['owner_user_id']; // account identity never leaves the account tables
  const locales = await db.prepare('SELECT * FROM recipe_locales WHERE recipe_id = ?').bind(id).all();
  const source = await db
    .prepare('SELECT * FROM sources WHERE id = ?')
    .bind((recipe as Record<string, unknown>)['source_id'] as string)
    .first();
  const images = await db
    .prepare(
      'SELECT id, kind, step_index, mime, bytes, width, height, style, source_name, source_url, license, created_at FROM recipe_images WHERE recipe_id = ? ORDER BY created_at',
    )
    .bind(id)
    .all();
  const draftPhoto = role === 'admin'
    ? await db
        .prepare('SELECT id, mime, bytes, width, height, status, created_at, moderated_at, moderated_by, image_id FROM draft_photos WHERE recipe_id = ? ORDER BY created_at DESC LIMIT 1')
        .bind(id)
        .first()
    : null;
  return { status: 200, data: { recipe, locales: locales.results, source, images: images.results, ...(draftPhoto ? { draft_photo: draftPhoto } : {}) } };
}

async function callSourcesList(db: D1Database, role: Role): Promise<CallResult> {
  const rows = await db
    .prepare(`SELECT id, name, url, license, cleared_at, notes FROM sources s WHERE NOT EXISTS (SELECT 1 FROM recipes r WHERE r.source_id = s.id AND ${privateRecipeSql('r', role)}) ORDER BY id`)
    .all();
  return { status: 200, data: { sources: rows.results } };
}

async function callSearchGapLogs(db: D1Database, args: Record<string, unknown>): Promise<CallResult> {
  const limit = Math.min(Math.max(Number(args['limit'] || 50), 1), 100);
  const rows = await db
    .prepare('SELECT id, query, locale, created_at FROM search_gap_logs ORDER BY id DESC LIMIT ?')
    .bind(limit)
    .all();
  return { status: 200, data: { logs: rows.results } };
}

async function callRecipesCreateDraft(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  // The shared contract validator owns shape, structured ingredients, the
  // exactly-one-original rule and the translation QA floor for multi-locale
  // submissions. Only validated fields reach the insert: injected extras
  // (cleared_at, status) cannot.
  const rawLocales = args['locales'];
  if (Array.isArray(rawLocales) && rawLocales.length > MAX_LOCALES) {
    return { status: 400, data: { error: `at most ${MAX_LOCALES} locales per call` } };
  }
  if (Array.isArray(rawLocales)) {
    for (const entry of rawLocales as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue;
      const reject = rejectCallerReviewFields(entry as Record<string, unknown>);
      if (reject) return { status: 400, data: { error: reject } };
    }
  }
  const result = validateRecipeSubmission(args);
  if (!result.ok) return { status: 400, data: { error: 'validation failed', failures: result.errors } };
  const sub = result.value;
  const times = parseTimeFields(args);
  if (!times.ok) return { status: 400, data: { error: times.error } };
  const category = parseCategoryField(args);
  if (!category.ok) return { status: 400, data: { error: category.error } };
  const finalCategory = category.present && category.value ? category.value : 'mains';
  // Canonicalize structured ingredients for storage and verify step tokens.
  const storedIngredients: IngredientEntry[][] = [];
  for (const l of sub.locales) {
    const canon = canonicalizeIngredients(l.ingredients);
    if (!canon.ok) return { status: 400, data: { error: canon.error } };
    const tokenErr = validateStepTokens(l.steps, canon.entries);
    if (tokenErr) return { status: 400, data: { error: tokenErr } };
    storedIngredients.push(canon.entries);
  }
  // Frozen-map reservation (migration 0005): a slug that served publicly for
  // another recipe can never be claimed again. Runs before the dry-run return
  // so a dry run reports the same 409 the confirmed call would. A new draft
  // has no id yet, so every alias row found belongs to another recipe.
  for (const l of sub.locales) {
    const claimSlug = l.slug ?? slugify(l.title);
    const holder = await slugReservedByOther(ctx, l.country, l.lang, claimSlug, '');
    if (holder) {
      return {
        status: 409,
        data: { error: 'slug is reserved by an earlier public URL of another recipe', country: l.country, lang: l.lang, slug: claimSlug },
      };
    }
  }
  if (ctx.dryRun) {
    return { status: 200, data: { dry_run: true, ok: true, locales: sub.locales.length } };
  }
  const id = newId();
  const sourceId = `src-${id}`;
  const now = new Date().toISOString();
  const statements = [
    ctx.db
      .prepare('INSERT INTO sources (id, name, url, license, cleared_at, notes) VALUES (?, ?, ?, ?, NULL, ?)')
      .bind(sourceId, sub.source.name, sub.source.url, sub.source.license, 'mcp draft - rights review pending'),
    ctx.db
      .prepare(
        'INSERT INTO recipes (id, source_id, origin_country, image_key, created_at, prep_minutes, cook_minutes, rest_minutes, total_minutes, base_servings, category) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        id,
        sourceId,
        sub.originCountry ?? null,
        now,
        times.values.prepMinutes ?? null,
        times.values.cookMinutes ?? null,
        times.values.restMinutes ?? null,
        times.values.totalMinutes ?? null,
        times.values.baseServings ?? null,
        finalCategory,
      ),
    ...sub.locales.map((l, i) =>
      ctx.db
        .prepare(
          'INSERT INTO recipe_locales (recipe_id, country, lang, title, slug, intro, ingredients_json, steps_json, status, translation_of, translation_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id,
          l.country,
          l.lang,
          l.title,
          l.slug ?? slugify(l.title),
          l.intro ?? null,
          JSON.stringify(storedIngredients[i]),
          JSON.stringify(l.steps),
          'draft',
          l.translationOf ?? null,
          l.translationMethod ?? null,
        ),
    ),
    // Audit in the same atomic batch as the write.
    auditStmt(ctx, 'recipes.create_draft', id, { locales: sub.locales.length }),
  ];
  try {
    await ctx.db.batch(statements);
  } catch (e) {
    if (String(e).includes('UNIQUE constraint')) {
      const first = sub.locales[0];
      const existing = first
        ? await ctx.db
            .prepare(`SELECT rl.recipe_id FROM recipe_locales rl JOIN recipes r ON r.id = rl.recipe_id WHERE rl.country = ? AND rl.lang = ? AND rl.slug = ? AND NOT ${privateRecipeSql('r', ctx.role)}`)
            .bind(first.country, first.lang, first.slug ?? slugify(first.title))
            .first<{ recipe_id: string }>()
        : null;
      return { status: 409, data: { error: 'a locale with this country/lang/slug already exists', existing_id: existing?.recipe_id ?? null } };
    }
    throw e;
  }
  return {
    status: 201,
    data: {
      id,
      source_id: sourceId,
      status: 'draft',
      locales: sub.locales.length,
      ...(times.warnings.length ? { warnings: times.warnings } : {}),
    },
  };
}

async function callRecipesUpdateDraft(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const locales = args['locales'];
  if (!id) return { status: 400, data: { error: 'id required' } };
  // Fail loudly on an unknown recipe so a mistyped backfill id can never
  // report success on a no-op write.
  const recipeExists = await ctx.db.prepare('SELECT id FROM recipes WHERE id = ?').bind(id).first();
  if (!recipeExists) return { status: 404, data: { error: 'recipe not found', id } };
  const hasLocaleUpdates = Array.isArray(locales) && locales.length > 0;
  if (!hasLocaleUpdates) {
    // A call without locale edits is valid only when it carries recipe-level
    // fields (times/servings/category), which update independently of locale
    // draft state.
    const timesProbe = parseTimeFields(args);
    const catProbe = parseCategoryField(args);
    const hasRecipeFields =
      (timesProbe.ok && Object.keys(timesProbe.values).length > 0) || (catProbe.ok && catProbe.present);
    if (!hasRecipeFields) {
      return { status: 400, data: { error: 'id and a non-empty locales array or recipe-level fields (times, baseServings, category) required' } };
    }
  }
  if (Array.isArray(locales) && locales.length > MAX_LOCALES) return { status: 400, data: { error: `at most ${MAX_LOCALES} locales per call` } };
  const existingRows = await ctx.db
    .prepare('SELECT country, lang, status, ingredients_json, steps_json, translation_of FROM recipe_locales WHERE recipe_id = ?')
    .bind(id)
    .all<{ country: string; lang: string; status: string; ingredients_json: string; steps_json: string; translation_of: string | null }>();
  // Pass 1: validate every locale before any write; a multi-locale call never
  // applies partially.
  type Planned = { key: string; stmt: D1PreparedStatement };
  const planned: Planned[] = [];
  for (const entry of (hasLocaleUpdates ? (locales as unknown[]) : [])) {
    if (typeof entry !== 'object' || entry === null) continue;
    const l = entry as Record<string, unknown>;
    const reject = rejectCallerReviewFields(l);
    if (reject) return { status: 400, data: { error: reject } };
    if (l['translationOf'] !== undefined || l['translation_of'] !== undefined || l['translationMethod'] !== undefined || l['translation_method'] !== undefined) {
      // Provenance is fixed at creation (create_draft/add_locale): changing it
      // would break the exactly-one-original invariant, so it is not editable.
      return { status: 400, data: { error: 'translation provenance is set at locale creation and is not editable' } };
    }
    const country = str(l['country'], 8);
    const lang = str(l['lang'], 8);
    if (!country || !lang) return { status: 400, data: { error: 'each locale needs country and lang' } };
    const existing = existingRows.results.find((r) => r.country === country && r.lang === lang);
    if (!existing) return { status: 404, data: { error: 'locale not found', id, country, lang } };
    if (existing.status !== 'draft') {
      return { status: 409, data: { error: 'only draft locales are editable', country, lang, status: existing.status } };
    }
    // Stored ingredients may be strings or schema-valid structured objects;
    // anything else is a shape this tool must not rewrite.
    let storedIngredients: IngredientEntry[];
    let storedSteps: string[];
    try {
      storedIngredients = JSON.parse(existing.ingredients_json) as IngredientEntry[];
      storedSteps = JSON.parse(existing.steps_json) as string[];
      const check = canonicalizeIngredients(storedIngredients);
      if (!check.ok || !Array.isArray(storedSteps) || !storedSteps.every((x) => typeof x === 'string')) {
        return { status: 409, data: { error: 'stored locale shape is not editable by this tool version', country, lang } };
      }
    } catch {
      return { status: 409, data: { error: 'stored locale shape is not editable by this tool version', country, lang } };
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    if (l['title'] !== undefined) {
      const title = str(l['title'], MAX_LEN.title);
      if (!title) return { status: 400, data: { error: 'invalid title' } };
      sets.push('title = ?');
      params.push(title);
    }
    if (l['intro'] !== undefined) {
      const intro = l['intro'] === null ? null : str(l['intro'], MAX_LEN.intro);
      if (l['intro'] !== null && !intro) return { status: 400, data: { error: 'invalid intro' } };
      sets.push('intro = ?');
      params.push(intro);
    }
    // Ingredients and steps are validated together: step {i:ref} tokens must
    // resolve against the effective (new or stored) ingredient list.
    let effective: IngredientEntry[] = storedIngredients;
    if (l['ingredients'] !== undefined) {
      const canon = canonicalizeIngredients(l['ingredients']);
      if (!canon.ok) return { status: 400, data: { error: canon.error } };
      effective = canon.entries;
      sets.push('ingredients_json = ?');
      params.push(JSON.stringify(canon.entries));
    }
    if (l['steps'] !== undefined) {
      const steps = validateStepsArray(l['steps']);
      if (!steps.ok) return { status: 400, data: { error: steps.error } };
      const tokenErr = validateStepTokens(steps.steps, effective);
      if (tokenErr) return { status: 400, data: { error: tokenErr } };
      sets.push('steps_json = ?');
      params.push(JSON.stringify(steps.steps));
    } else if (l['ingredients'] !== undefined) {
      // Ingredients changed but steps did not: stored steps must still resolve.
      const tokenErr = validateStepTokens(storedSteps, effective);
      if (tokenErr) return { status: 400, data: { error: tokenErr } };
    }
    if (sets.length > 0 && existing.translation_of !== null) {
      // Any edit to a translation clears its review stamp, so a reviewed
      // translation cannot be silently altered before publish.
      sets.push('translation_reviewed_at = NULL', 'translation_reviewed_by = NULL', 'translation_reviewer_kind = NULL');
    }
    if (!sets.length) continue;
    planned.push({
      key: `${country}/${lang}`,
      stmt: ctx.db
        .prepare(`UPDATE recipe_locales SET ${sets.join(', ')} WHERE recipe_id = ? AND country = ? AND lang = ?`)
        .bind(...params, id, country, lang),
    });
  }
  // Top-level structured timing/yield fields (migration 0004) live on the
  // recipe, not the locale: translation-invariant, edited independently of
  // locale draft state. A field set to null clears it.
  const times = parseTimeFields(args);
  if (!times.ok) return { status: 400, data: { error: times.error } };
  const category = parseCategoryField(args);
  if (!category.ok) return { status: 400, data: { error: category.error } };
  const finalCategory = category.present && category.value ? category.value : 'mains';
  const timeSets: string[] = [];
  const timeParams: unknown[] = [];
  const TIME_COLS: Record<string, string> = {
    prepMinutes: 'prep_minutes',
    cookMinutes: 'cook_minutes',
    restMinutes: 'rest_minutes',
    totalMinutes: 'total_minutes',
    baseServings: 'base_servings',
  };
  for (const [field, col] of Object.entries(TIME_COLS)) {
    if (field in times.values) {
      timeSets.push(`${col} = ?`);
      timeParams.push(times.values[field as keyof typeof times.values] ?? null);
    }
  }
  if (category.present) {
    timeSets.push('category = ?');
    timeParams.push(category.value);
  }
  const recipeFields = [...Object.keys(times.values), ...(category.present ? ['category'] : [])];
  const updated = planned.map((pl) => pl.key);
  if (ctx.dryRun) {
    return {
      status: 200,
      data: { dry_run: true, ok: true, id, updated, recipe_fields: recipeFields, ...(times.warnings.length ? { warnings: times.warnings } : {}) },
    };
  }
  const stmts = [...planned.map((pl) => pl.stmt)];
  if (timeSets.length) {
    stmts.push(ctx.db.prepare(`UPDATE recipes SET ${timeSets.join(', ')} WHERE id = ?`).bind(...timeParams, id));
  }
  if (stmts.length) {
    // Content mutation and audit row commit in one atomic batch.
    await ctx.db.batch([...stmts, auditStmt(ctx, 'recipes.update_draft', id, { updated, recipe_fields: recipeFields })]);
  }
  return {
    status: 200,
    data: { id, updated, recipe_fields: recipeFields, ...(times.warnings.length ? { warnings: times.warnings } : {}) },
  };
}

async function callRecipesAddLocale(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const l = (typeof args['locale'] === 'object' && args['locale'] !== null ? args['locale'] : {}) as Record<string, unknown>;
  if (!id) return { status: 400, data: { error: 'id required' } };
  const recipe = await ctx.db.prepare('SELECT id FROM recipes WHERE id = ?').bind(id).first();
  if (!recipe) return { status: 404, data: { error: 'recipe not found', id } };
  const reject = rejectCallerReviewFields(l);
  if (reject) return { status: 400, data: { error: reject } };
  const country = str(l['country'], 8);
  const lang = str(l['lang'], 8);
  const title = str(l['title'], MAX_LEN.title);
  if (!country || !lang || !title) return { status: 400, data: { error: 'locale needs country, lang, title' } };
  if (!getCountry(country)) return { status: 400, data: { error: 'unknown country', country } };
  if (!localesFor(country).includes(lang)) return { status: 400, data: { error: 'locale not enabled for this country', country, lang } };
  const intro = l['intro'] === undefined || l['intro'] === null ? null : str(l['intro'], MAX_LEN.intro);
  if (l['intro'] !== undefined && l['intro'] !== null && !intro) return { status: 400, data: { error: 'invalid intro' } };
  const canon = canonicalizeIngredients(l['ingredients']);
  if (!canon.ok) return { status: 400, data: { error: canon.error } };
  const steps = validateStepsArray(l['steps']);
  if (!steps.ok) return { status: 400, data: { error: steps.error } };
  const tokenErr = validateStepTokens(steps.steps, canon.entries);
  if (tokenErr) return { status: 400, data: { error: tokenErr } };

  const existingRows = await ctx.db
    .prepare('SELECT country, lang, ingredients_json, steps_json, translation_of FROM recipe_locales WHERE recipe_id = ?')
    .bind(id)
    .all<{ country: string; lang: string; ingredients_json: string; steps_json: string; translation_of: string | null }>();
  const knownKeys = new Set(existingRows.results.map((r) => `${r.country}/${r.lang}`));
  if (knownKeys.has(`${country}/${lang}`)) {
    return { status: 409, data: { error: 'locale already exists', id, country, lang } };
  }
  // A locale added to an existing recipe is always a translation: the single
  // original already exists and the new locale must point at it.
  const prov = readProvenance(l);
  if (!prov.of || !prov.method) {
    return { status: 400, data: { error: "added locales must carry translationOf + translationMethod ('human'|'machine')" } };
  }
  if (prov.method !== 'human' && prov.method !== 'machine') {
    return { status: 400, data: { error: "translationMethod must be 'human' or 'machine'" } };
  }
  if (prov.of === `${country}/${lang}`) {
    return { status: 400, data: { error: 'translationOf cannot reference the locale itself' } };
  }
  const source = existingRows.results.find((r) => `${r.country}/${r.lang}` === prov.of);
  if (!source) return { status: 400, data: { error: `translationOf target not found on this recipe: ${prov.of}` } };
  if (source.translation_of !== null) {
    return { status: 400, data: { error: 'translationOf must name the original locale, not another translation' } };
  }
  // The translation QA floor runs at creation, against the stored source row.
  let srcContent: { ingredients: IngredientEntry[]; steps: string[] };
  try {
    srcContent = { ingredients: JSON.parse(source.ingredients_json) as IngredientEntry[], steps: JSON.parse(source.steps_json) as string[] };
  } catch {
    return { status: 409, data: { error: 'stored source locale content is not parseable' } };
  }
  const problems = translationGateProblems(srcContent, { ingredients: canon.entries, steps: steps.steps });
  if (problems.length) {
    return { status: 400, data: { error: 'translation QA gate failed', problems } };
  }
  const slug = str(l['slug'], 200) ?? slugify(title);
  if (!SLUG_PATTERN.test(slug)) return { status: 400, data: { error: 'invalid slug' } };
  // Frozen-map reservation (migration 0005), same rule as create_draft.
  // Checked before the dry-run return so a dry run reports the same 409.
  const aliasHolder = await slugReservedByOther(ctx, country, lang, slug, id);
  if (aliasHolder) {
    return {
      status: 409,
      data: { error: 'slug is reserved by an earlier public URL of another recipe', country, lang, slug },
    };
  }
  if (ctx.dryRun) return { status: 200, data: { dry_run: true, ok: true, id, locale: `${country}/${lang}` } };
  try {
    await ctx.db.batch([
      ctx.db
        .prepare(
          'INSERT INTO recipe_locales (recipe_id, country, lang, title, slug, intro, ingredients_json, steps_json, status, translation_of, translation_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, country, lang, title, slug, intro, JSON.stringify(canon.entries), JSON.stringify(steps.steps), 'draft', prov.of, prov.method),
      auditStmt(ctx, 'recipes.add_locale', id, { locale: `${country}/${lang}`, translation_of: prov.of }),
    ]);
  } catch (e) {
    if (String(e).includes('UNIQUE constraint')) {
      return { status: 409, data: { error: 'a locale with this country/lang/slug already exists', slug } };
    }
    throw e;
  }
  return { status: 201, data: { id, locale: `${country}/${lang}`, status: 'draft', translation_of: prov.of } };
}

async function callRecipesTranslateLocale(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const country = str(args['country'], 8);
  const lang = str(args['lang'], 8);
  if (!id || !country || !lang) {
    return { status: 400, data: { error: 'id, country, and lang are required' } };
  }
  if (!getCountry(country)) return { status: 400, data: { error: 'unknown country', country } };
  if (!localesFor(country).includes(lang)) {
    return { status: 400, data: { error: 'locale not enabled for this country', country, lang } };
  }
  if (lang !== 'en' && lang !== 'es' && lang !== 'fr') {
    return { status: 400, data: { error: 'target lang must be en, es, or fr', lang } };
  }
  const apiKey = ctx.geminiApiKey?.trim();
  if (!apiKey) {
    return { status: 503, data: { error: 'GEMINI_API_KEY is not configured on this worker' } };
  }
  const recipe = await ctx.db.prepare('SELECT id FROM recipes WHERE id = ?').bind(id).first();
  if (!recipe) return { status: 404, data: { error: 'recipe not found', id } };

  const existingRows = await ctx.db
    .prepare('SELECT country, lang, title, intro, ingredients_json, steps_json, translation_of FROM recipe_locales WHERE recipe_id = ?')
    .bind(id)
    .all<{
      country: string;
      lang: string;
      title: string;
      intro: string | null;
      ingredients_json: string;
      steps_json: string;
      translation_of: string | null;
    }>();
  if (existingRows.results.some((r) => r.country === country && r.lang === lang)) {
    return { status: 409, data: { error: 'locale already exists', id, country, lang } };
  }
  const source = existingRows.results.find((r) => r.translation_of === null);
  if (!source) return { status: 409, data: { error: 'no original source locale found on this recipe', id } };
  const sourceKey = `${source.country}/${source.lang}`;
  if (sourceKey === `${country}/${lang}`) {
    return { status: 409, data: { error: 'target matches source locale', id, locale: sourceKey } };
  }

  let srcIngredients: IngredientEntry[];
  let srcSteps: string[];
  try {
    srcIngredients = JSON.parse(source.ingredients_json) as IngredientEntry[];
    srcSteps = JSON.parse(source.steps_json) as string[];
  } catch {
    return { status: 409, data: { error: 'stored source locale content is not parseable' } };
  }

  const requestedSlug = args['slug'] !== undefined ? str(args['slug'], 200) : null;
  if (requestedSlug !== null) {
    if (!SLUG_PATTERN.test(requestedSlug)) return { status: 400, data: { error: 'invalid slug' } };
    const aliasHolder = await slugReservedByOther(ctx, country, lang, requestedSlug, id);
    if (aliasHolder) {
      return {
        status: 409,
        data: { error: 'slug is reserved by an earlier public URL of another recipe', country, lang, slug: requestedSlug },
      };
    }
  }

  if (ctx.dryRun) {
    return { status: 200, data: { dry_run: true, ok: true, id, locale: `${country}/${lang}`, translation_of: sourceKey } };
  }

  let translated;
  try {
    translated = await translateStructuredRecipeWithGemini(
      {
        sourceLang: source.lang,
        targetLang: lang,
        title: source.title,
        intro: source.intro,
        ingredients: srcIngredients,
        steps: srcSteps,
      },
      apiKey,
    );
  } catch (e) {
    return { status: 422, data: { error: e instanceof Error ? e.message : 'translation failed' } };
  }

  const canon = canonicalizeIngredients(translated.ingredients);
  if (!canon.ok) return { status: 422, data: { error: canon.error } };
  const steps = validateStepsArray(translated.steps);
  if (!steps.ok) return { status: 422, data: { error: steps.error } };
  const problems = translationGateProblems(
    { ingredients: srcIngredients, steps: srcSteps },
    { ingredients: canon.entries, steps: steps.steps },
  );
  if (problems.length) {
    return { status: 422, data: { error: 'translation QA gate failed', problems } };
  }

  let slug = requestedSlug ?? (slugify(translated.title) || `recipe-${id.slice(0, 6)}`);
  const checkTaken = async (candidate: string) => {
    const alias = await slugReservedByOther(ctx, country, lang, candidate, id);
    if (alias) return true;
    const row = await ctx.db
      .prepare('SELECT 1 AS x FROM recipe_locales WHERE country = ? AND lang = ? AND slug = ? LIMIT 1')
      .bind(country, lang, candidate)
      .first();
    return Boolean(row);
  };
  if (await checkTaken(slug)) {
    if (requestedSlug !== null) {
      return { status: 409, data: { error: 'slug already in use', country, lang, slug } };
    }
    slug = `${slug.slice(0, 180)}-${id.slice(0, 6)}`;
    if (!SLUG_PATTERN.test(slug) || (await checkTaken(slug))) {
      return { status: 409, data: { error: 'could not allocate unique slug', country, lang, slug } };
    }
  }

  try {
    await ctx.db.batch([
      ctx.db
        .prepare(
          'INSERT INTO recipe_locales (recipe_id, country, lang, title, slug, intro, ingredients_json, steps_json, status, translation_of, translation_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id,
          country,
          lang,
          translated.title,
          slug,
          translated.intro,
          JSON.stringify(canon.entries),
          JSON.stringify(steps.steps),
          'draft',
          sourceKey,
          'machine',
        ),
      auditStmt(ctx, 'recipes.translate_locale', id, { locale: `${country}/${lang}`, translation_of: sourceKey, slug }),
    ]);
  } catch (e) {
    if (String(e).includes('UNIQUE constraint')) {
      return { status: 409, data: { error: 'a locale with this country/lang/slug already exists', slug } };
    }
    throw e;
  }
  return {
    status: 201,
    data: { id, locale: `${country}/${lang}`, slug, title: translated.title, status: 'draft', translation_of: sourceKey },
  };
}

async function callMarkReviewed(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  // Fail closed while the human-vs-agent translation publication policy is
  // unresolved: the tool exists only when the deployment opts in.
  if (!ctx.translationReviewEnabled) {
    return { status: 403, data: { error: 'translation review is not enabled on this deployment' } };
  }
  const id = str(args['id'], 64);
  const country = str(args['country'], 8);
  const lang = str(args['lang'], 8);
  if (!id || !country || !lang) return { status: 400, data: { error: 'id, country and lang required' } };
  if (args['confirmed'] !== true) {
    return { status: 400, data: { error: 'confirmed: true required to mark a translation reviewed' } };
  }
  const note = str(args['note'], 500);
  if (!note) return { status: 400, data: { error: 'note required (what the reviewer checked)' } };
  type Row = {
    status: string;
    ingredients_json: string;
    steps_json: string;
    translation_of: string | null;
    translation_reviewed_at: string | null;
  };
  const target = await ctx.db
    .prepare('SELECT status, ingredients_json, steps_json, translation_of, translation_reviewed_at FROM recipe_locales WHERE recipe_id = ? AND country = ? AND lang = ?')
    .bind(id, country, lang)
    .first<Row>();
  if (!target) return { status: 404, data: { error: 'locale not found', id, country, lang } };
  if (target.status !== 'draft') return { status: 409, data: { error: 'only draft locales are reviewed', status: target.status } };
  if (!target.translation_of) return { status: 409, data: { error: 'locale is not a translation (no translation_of)' } };
  if (target.translation_reviewed_at) return { status: 409, data: { error: 'translation already reviewed; editing clears the stamp' } };
  const m = /^([a-z]{2})\/([a-z]{2})$/.exec(target.translation_of);
  if (!m) return { status: 409, data: { error: 'stored translation_of is malformed', translation_of: target.translation_of } };
  const source = await ctx.db
    .prepare('SELECT status, ingredients_json, steps_json FROM recipe_locales WHERE recipe_id = ? AND country = ? AND lang = ?')
    .bind(id, m[1], m[2])
    .first<{ status: string; ingredients_json: string; steps_json: string }>();
  if (!source) return { status: 409, data: { error: 'source locale not found', translation_of: target.translation_of } };
  if (source.status !== 'published') {
    return { status: 409, data: { error: 'source locale must be published before its translations are reviewed', translation_of: target.translation_of } };
  }

  let srcContent: { ingredients: IngredientEntry[]; steps: string[] };
  let dstContent: { ingredients: IngredientEntry[]; steps: string[] };
  try {
    srcContent = { ingredients: JSON.parse(source.ingredients_json) as IngredientEntry[], steps: JSON.parse(source.steps_json) as string[] };
    dstContent = { ingredients: JSON.parse(target.ingredients_json) as IngredientEntry[], steps: JSON.parse(target.steps_json) as string[] };
  } catch {
    return { status: 409, data: { error: 'stored locale content is not parseable' } };
  }
  const problems = translationGateProblems(srcContent, dstContent);

  if (problems.length) {
    // Failed reviews are audited too: the attempt is evidence.
    await ctx.db.batch([
      auditStmt(ctx, 'translations.mark_reviewed', id, { locale: `${country}/${lang}`, ok: false, problems, note }),
    ]);
    return { status: 409, data: { error: 'translation QA gate failed', problems } };
  }
  if (ctx.dryRun) return { status: 200, data: { dry_run: true, ok: true, id, locale: `${country}/${lang}` } };
  // Server stamps the review: time and reviewer come from the authenticated
  // key, never from caller content. reviewer_kind stays NULL: possessing a
  // key proves neither a human nor an agent reviewer.
  await ctx.db.batch([
    ctx.db
      .prepare("UPDATE recipe_locales SET translation_reviewed_at = datetime('now'), translation_reviewed_by = ?, translation_reviewer_kind = NULL WHERE recipe_id = ? AND country = ? AND lang = ?")
      .bind(ctx.actor, id, country, lang),
    auditStmt(ctx, 'translations.mark_reviewed', id, { locale: `${country}/${lang}`, ok: true, translation_of: target.translation_of, note, reviewer: ctx.actor }),
  ]);
  return { status: 200, data: { id, locale: `${country}/${lang}`, reviewed: true, reviewer: ctx.actor } };
}

async function callStatusChange(
  ctx: CallCtx,
  args: Record<string, unknown>,
  kind: 'recipe' | 'blog',
  target: 'published' | 'draft',
): Promise<CallResult> {
  const id = str(args['id'], 64);
  if (!id) return { status: 400, data: { error: 'id required' } };
  const country = str(args['country'], 8);
  const lang = str(args['lang'], 8);
  if ((country && !lang) || (!country && lang)) {
    return { status: 400, data: { error: 'country and lang must be given together' } };
  }
  const tool = `${kind === 'recipe' ? 'recipes' : 'blog'}.${target === 'published' ? 'publish' : 'unpublish'}`;
  let ownerUserId: string | null = null;
  let notifyLang: string | null = null;
  let wasAlreadyPublished = false;
  if (kind === 'recipe') {
    const recipe = await ctx.db
      .prepare('SELECT r.id, r.owner_user_id, r.notify_lang, s.cleared_at FROM recipes r JOIN sources s ON s.id = r.source_id WHERE r.id = ?')
      .bind(id)
      .first<{ id: string; owner_user_id: string | null; notify_lang: string | null; cleared_at: string | null }>();
    if (!recipe) return { status: 404, data: { error: 'recipe not found', id } };
    ownerUserId = recipe.owner_user_id;
    notifyLang = recipe.notify_lang;
    if (target === 'published' && ownerUserId) {
      const already = await ctx.db.prepare("SELECT 1 AS x FROM recipe_locales WHERE recipe_id = ? AND status = 'published' LIMIT 1").bind(id).first();
      wasAlreadyPublished = Boolean(already);
    }
    if (target === 'published' && !recipe.cleared_at) {
      return {
        status: 409,
        data: { error: 'source rights not cleared', id, hint: 'sources.clear_rights after rights review' },
      };
    }
    if (target === 'published') {
      // A translated locale publishes only after translations.mark_reviewed
      // has stamped it. Unreviewed translations fail closed.
      const conds = ['recipe_id = ?', 'translation_of IS NOT NULL', 'translation_reviewed_at IS NULL', "status = 'draft'"];
      const params: unknown[] = [id];
      if (country && lang) {
        conds.push('country = ?', 'lang = ?');
        params.push(country, lang);
      }
      const unreviewed = await ctx.db
        .prepare(`SELECT country, lang FROM recipe_locales WHERE ${conds.join(' AND ')}`)
        .bind(...params)
        .all<{ country: string; lang: string }>();
      if (unreviewed.results.length) {
        return {
          status: 409,
          data: {
            error: 'translated locales are not reviewed',
            locales: unreviewed.results.map((r) => `${r.country}/${r.lang}`),
            hint: 'translations.mark_reviewed (when translation review is enabled on this deployment)',
          },
        };
      }
    }
  } else {
    const post = await ctx.db.prepare('SELECT id FROM blog_posts WHERE id = ?').bind(id).first();
    if (!post) return { status: 404, data: { error: 'blog post not found', id } };
    // Blog publish has its own vetting gate (blogs carry no source row): an
    // explicit confirmation plus a written review note, both audited.
    if (target === 'published') {
      if (args['confirmed'] !== true) {
        return { status: 400, data: { error: 'confirmed: true required to publish a blog post' } };
      }
      if (!str(args['review'], 2000)) {
        return { status: 400, data: { error: 'review note required (who vetted the post and why it is publishable)' } };
      }
    }
  }
  const from = target === 'published' ? 'draft' : 'published';
  const table = kind === 'recipe' ? 'recipe_locales' : 'blog_post_locales';
  const fk = kind === 'recipe' ? 'recipe_id' : 'post_id';
  const scope = country ? ' AND country = ? AND lang = ?' : '';
  const countBind: unknown[] = country ? [id, country, lang] : [id];
  const matched = await ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${fk} = ? AND status = '${from}'${scope}`)
    .bind(...countBind)
    .first<{ n: number }>();
  const matchedCount = Number(matched?.n ?? 0);
  if (matchedCount === 0) {
    return { status: 409, data: { error: `no ${from} locales matched`, id, country: country ?? null, lang: lang ?? null } };
  }
  const pendingDraftPhoto = kind === 'recipe' && target === 'published'
    ? await ctx.db.prepare("SELECT id FROM draft_photos WHERE recipe_id = ? AND status = 'pending' LIMIT 1").bind(id).first<{ id: string }>()
    : null;
  const approvePhoto = kind === 'recipe' && target === 'published' && args['approvePhoto'] === true;
  if (ctx.dryRun) {
    return {
      status: 200,
      data: {
        dry_run: true,
        ok: true,
        id,
        would_set: target,
        matching_locales: matchedCount,
        ...(pendingDraftPhoto ? { pending_draft_photo: true, would_approve_photo: approvePhoto } : {}),
      },
    };
  }
  const bind: unknown[] = country ? [target, id, country, lang] : [target, id];
  const statements = [];
  let promotedPhoto: Awaited<ReturnType<typeof planDraftPhotoApproval>> | null = null;
  if (approvePhoto && pendingDraftPhoto) {
    promotedPhoto = await planDraftPhotoApproval(ctx, id);
    if (promotedPhoto.error) return promotedPhoto.error;
  }
  if (kind === 'recipe' && target === 'draft') {
    // Frozen map (migration 0005): slugs leaving the sitemap are reserved
    // permanently so their old URLs keep resolving and can never be claimed
    // by another recipe. Runs before the status update inside the same
    // atomic batch so it reads the pre-update published slugs.
    statements.push(
      ctx.db
        .prepare(
          `INSERT OR IGNORE INTO recipe_slug_aliases (country, lang, slug, recipe_id) SELECT country, lang, slug, recipe_id FROM recipe_locales WHERE recipe_id = ? AND status = '${from}'${scope}`,
        )
        .bind(...countBind),
    );
  }
  // Content mutation and audit row commit in one atomic batch.
  const now = new Date().toISOString();
  statements.push(
    ctx.db.prepare(`UPDATE ${table} SET status = ? WHERE ${fk} = ? AND status = '${from}'${scope}`).bind(...bind),
    ...(kind === 'recipe' && target === 'published' && ownerUserId
      ? [
          ctx.db
            .prepare("UPDATE recipes SET review_status = 'published', review_note = NULL, reviewed_at = ?, reviewed_by = ? WHERE id = ?")
            .bind(now, ctx.actor, id),
        ]
      : []),
    ...(promotedPhoto?.stmts ?? []),
    auditStmt(ctx, tool, id, {
      locales_changed: matchedCount,
      ...(country ? { country, lang } : {}),
      ...(promotedPhoto?.imageId ? { approved_photo_image_id: promotedPhoto.imageId } : {}),
      ...(kind === 'blog' && target === 'published' ? { review: args['review'] } : {}),
    }),
  );
  try {
    await ctx.db.batch(statements);
  } catch (e) {
    if (promotedPhoto?.destKey && ctx.images) {
      await ctx.images.delete(promotedPhoto.destKey).catch(() => {});
    }
    throw e;
  }
  if (promotedPhoto?.privateR2Key && ctx.images) {
    await ctx.images.delete(promotedPhoto.privateR2Key).catch(() => {});
  }
  let reviewNotice: string | null = null;
  if (kind === 'recipe' && target === 'published' && ownerUserId && !wasAlreadyPublished) {
    const liveLoc = await ctx.db
      .prepare("SELECT country, lang, slug, title FROM recipe_locales WHERE recipe_id = ? AND status = 'published' ORDER BY CASE WHEN lang = ? THEN 0 ELSE 1 END, country, lang LIMIT 1")
      .bind(id, notifyLang ?? 'en')
      .first<{ country: string; lang: string; slug: string; title: string }>();
    reviewNotice = await notifyAuthor(ctx, {
      recipeId: id,
      userId: ownerUserId,
      lang: notifyLang,
      kind: 'published',
      title: liveLoc?.title,
      livePath: liveLoc ? recipePathFor(liveLoc.country, liveLoc.lang, liveLoc.slug) : null,
    });
  }
  return {
    status: 200,
    data: {
      id,
      status: target,
      locales_changed: matchedCount,
      ...(promotedPhoto?.imageId ? { approved_photo_image_id: promotedPhoto.imageId } : pendingDraftPhoto ? { pending_draft_photo: true } : {}),
      ...(reviewNotice ? { review_notice: reviewNotice } : {}),
    },
  };
}

async function callSourcesUpdate(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  if (!id) return { status: 400, data: { error: 'id required' } };
  const existing = await ctx.db.prepare('SELECT id FROM sources WHERE id = ?').bind(id).first();
  if (!existing) return { status: 404, data: { error: 'source not found', id } };
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const col of ['name', 'url', 'license', 'notes'] as const) {
    const v = args[col];
    if (v === undefined) continue;
    if (v !== null && typeof v !== 'string') return { status: 400, data: { error: `${col} must be a string` } };
    if (col === 'url' && typeof v === 'string' && !(v.startsWith('https://') || v.startsWith('internal:'))) {
      return { status: 400, data: { error: 'url must be https:// (or internal: for dev fixtures)' } };
    }
    sets.push(`${col} = ?`);
    params.push(v);
  }
  if (!sets.length) return { status: 400, data: { error: 'no fields to update' } };
  const updated = sets.map((st) => st.split(' ')[0]);
  if (ctx.dryRun) return { status: 200, data: { dry_run: true, ok: true, id, updated } };
  await ctx.db.batch([
    ctx.db.prepare(`UPDATE sources SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id),
    auditStmt(ctx, 'sources.update', id, { updated }),
  ]);
  return { status: 200, data: { id, updated } };
}

const SET_CREDIT_MAX_IDS = 100;

type CreditSnapshot = {
  recipes: { id: string; authorName: string | null }[];
  locales: { recipeId: string; country: string; lang: string; slug: string; intro: string | null }[];
  sources: { id: string; name: string }[];
};

function chunkIds(ids: string[], size = 50): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

async function callSetCredit(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const op = args['op'] === undefined ? 'apply' : args['op'];
  if (op !== 'apply' && op !== 'restore') return { status: 400, data: { error: "op must be 'apply' or 'restore'" } };
  const rawIds = args['ids'];
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > SET_CREDIT_MAX_IDS) {
    return { status: 400, data: { error: `ids must be an array of 1-${SET_CREDIT_MAX_IDS} recipe ids` } };
  }
  const ids: string[] = [];
  for (const v of rawIds) {
    const id = str(v, 64);
    if (!id) return { status: 400, data: { error: 'every id must be a non-empty string' } };
    if (!ids.includes(id)) ids.push(id);
  }
  const idSet = new Set(ids);

  // Load the target recipes: curated only (no owner), all must exist.
  const recipeRows: { id: string; source_id: string; author_name: string | null; owner_user_id: string | null }[] = [];
  for (const part of chunkIds(ids)) {
    const q = part.map(() => '?').join(',');
    const res = await ctx.db
      .prepare(`SELECT id, source_id, author_name, owner_user_id FROM recipes WHERE id IN (${q})`)
      .bind(...part)
      .all<{ id: string; source_id: string; author_name: string | null; owner_user_id: string | null }>();
    recipeRows.push(...(res.results ?? []));
  }
  const found = new Set(recipeRows.map((r) => r.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) return { status: 404, data: { error: 'recipes not found', missing } };
  const owned = recipeRows.filter((r) => r.owner_user_id !== null).map((r) => r.id);
  if (owned.length) return { status: 403, data: { error: 'user-owned recipes cannot be edited with set_credit', ids: owned } };

  if (op === 'restore') {
    const snap = args['snapshot'] as Partial<CreditSnapshot> | undefined;
    if (!snap || !Array.isArray(snap.recipes) || !Array.isArray(snap.locales) || !Array.isArray(snap.sources)) {
      return { status: 400, data: { error: 'snapshot with recipes, locales and sources arrays required for restore' } };
    }
    const stmts: D1PreparedStatement[] = [];
    for (const r of snap.recipes) {
      if (!r || typeof r.id !== 'string' || !idSet.has(r.id)) return { status: 400, data: { error: 'snapshot recipe not in ids', id: (r as { id?: unknown })?.id } };
      if (r.authorName !== null && typeof r.authorName !== 'string') return { status: 400, data: { error: 'snapshot authorName invalid' } };
      stmts.push(ctx.db.prepare('UPDATE recipes SET author_name = ? WHERE id = ?').bind(r.authorName, r.id));
    }
    const sourceOk = new Set(recipeRows.map((r) => r.source_id));
    for (const l of snap.locales) {
      if (!l || !idSet.has(l.recipeId) || typeof l.country !== 'string' || typeof l.lang !== 'string' || typeof l.slug !== 'string') {
        return { status: 400, data: { error: 'snapshot locale invalid or not in ids' } };
      }
      if (l.intro !== null && typeof l.intro !== 'string') return { status: 400, data: { error: 'snapshot intro invalid' } };
      stmts.push(
        ctx.db
          .prepare('UPDATE recipe_locales SET intro = ? WHERE recipe_id = ? AND country = ? AND lang = ? AND slug = ?')
          .bind(l.intro, l.recipeId, l.country, l.lang, l.slug),
      );
    }
    for (const sRow of snap.sources) {
      if (!sRow || typeof sRow.id !== 'string' || !sourceOk.has(sRow.id) || typeof sRow.name !== 'string' || !sRow.name) {
        return { status: 400, data: { error: 'snapshot source invalid or not used by ids' } };
      }
      stmts.push(ctx.db.prepare('UPDATE sources SET name = ? WHERE id = ?').bind(sRow.name, sRow.id));
    }
    const counts = { recipes: snap.recipes.length, locales: snap.locales.length, sources: snap.sources.length };
    if (ctx.dryRun) return { status: 200, data: { dry_run: true, ok: true, op, would_restore: counts } };
    await ctx.db.batch([...stmts, auditStmt(ctx, 'recipes.set_credit', null, { op: 'restore', ids, restored: counts })]);
    return { status: 200, data: { op, restored: counts } };
  }

  // op === 'apply'
  const authorName = args['authorName'] === undefined ? undefined : str(args['authorName'], MAX_LEN.author);
  if (args['authorName'] !== undefined && !authorName) return { status: 400, data: { error: 'authorName must be 1-100 characters' } };
  let from: string | null = null;
  let to = '';
  if (args['replace'] !== undefined) {
    const rep = args['replace'] as { from?: unknown; to?: unknown } | null;
    from = rep && typeof rep === 'object' ? str(rep.from, 200) : null;
    if (!from || from.length < 3) return { status: 400, data: { error: 'replace.from must be a literal of 3-200 characters' } };
    if (!rep || typeof rep.to !== 'string' || rep.to.length > 200) return { status: 400, data: { error: 'replace.to must be a string up to 200 characters' } };
    to = rep.to;
    if (to.includes(from)) return { status: 400, data: { error: 'replace.to must not contain replace.from' } };
  }
  if (authorName === undefined && from === null) return { status: 400, data: { error: 'authorName and/or replace required' } };

  const snapshot: CreditSnapshot = { recipes: [], locales: [], sources: [] };
  const stmts: D1PreparedStatement[] = [];
  if (authorName) {
    for (const r of recipeRows) {
      if (r.author_name === authorName) continue;
      snapshot.recipes.push({ id: r.id, authorName: r.author_name });
      stmts.push(ctx.db.prepare('UPDATE recipes SET author_name = ? WHERE id = ?').bind(authorName, r.id));
    }
  }
  const sample: { kind: string; id: string; before: string; after: string }[] = [];
  if (from) {
    for (const part of chunkIds(ids)) {
      const q = part.map(() => '?').join(',');
      const res = await ctx.db
        .prepare(`SELECT recipe_id, country, lang, slug, intro FROM recipe_locales WHERE recipe_id IN (${q})`)
        .bind(...part)
        .all<{ recipe_id: string; country: string; lang: string; slug: string; intro: string | null }>();
      for (const l of res.results ?? []) {
        if (!l.intro || !l.intro.includes(from)) continue;
        const next = l.intro.split(from).join(to);
        if (next.length > MAX_LEN.intro) return { status: 400, data: { error: 'replacement would exceed intro length', recipe_id: l.recipe_id } };
        snapshot.locales.push({ recipeId: l.recipe_id, country: l.country, lang: l.lang, slug: l.slug, intro: l.intro });
        stmts.push(
          ctx.db
            .prepare('UPDATE recipe_locales SET intro = ? WHERE recipe_id = ? AND country = ? AND lang = ? AND slug = ?')
            .bind(next, l.recipe_id, l.country, l.lang, l.slug),
        );
        if (sample.length < 3) sample.push({ kind: 'intro', id: `${l.recipe_id}:${l.country}/${l.lang}`, before: l.intro.slice(0, 80), after: next.slice(0, 80) });
      }
    }
    const sourceIds = [...new Set(recipeRows.map((r) => r.source_id))];
    for (const part of chunkIds(sourceIds)) {
      const q = part.map(() => '?').join(',');
      const shared = await ctx.db
        .prepare(`SELECT DISTINCT source_id FROM recipes WHERE source_id IN (${q}) AND id NOT IN (${ids.map(() => '?').join(',')})`)
        .bind(...part, ...ids)
        .all<{ source_id: string }>();
      const sharedIds = (shared.results ?? []).map((x) => x.source_id);
      const res = await ctx.db
        .prepare(`SELECT id, name FROM sources WHERE id IN (${q})`)
        .bind(...part)
        .all<{ id: string; name: string }>();
      for (const srow of res.results ?? []) {
        if (!srow.name.includes(from)) continue;
        if (sharedIds.includes(srow.id)) {
          return { status: 409, data: { error: 'source is shared with recipes outside ids; not renamed', source_id: srow.id } };
        }
        const next = srow.name.split(from).join(to);
        if (!next.trim()) return { status: 400, data: { error: 'replacement would empty a source name', source_id: srow.id } };
        snapshot.sources.push({ id: srow.id, name: srow.name });
        stmts.push(ctx.db.prepare('UPDATE sources SET name = ? WHERE id = ?').bind(next, srow.id));
        if (sample.length < 4) sample.push({ kind: 'source', id: srow.id, before: srow.name.slice(0, 80), after: next.slice(0, 80) });
      }
    }
  }
  const counts = { recipes: snapshot.recipes.length, locales: snapshot.locales.length, sources: snapshot.sources.length };
  if (ctx.dryRun) {
    return { status: 200, data: { dry_run: true, ok: true, op, ids: ids.length, would_change: counts, sample, snapshot } };
  }
  if (stmts.length === 0) return { status: 200, data: { op, changed: counts, snapshot, note: 'nothing to change' } };
  await ctx.db.batch([
    ...stmts,
    auditStmt(ctx, 'recipes.set_credit', null, { op, ids, authorName: authorName ?? null, replace: from ? { from, to } : null, changed: counts, snapshot }),
  ]);
  return { status: 200, data: { op, changed: counts, snapshot } };
}

async function callSourcesClearRights(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const notes = str(args['notes'], 2000);
  if (!id) return { status: 400, data: { error: 'id required' } };
  if (args['confirmed'] !== true) {
    return { status: 400, data: { error: 'confirmed: true required to clear source rights' } };
  }
  if (!notes) return { status: 400, data: { error: 'notes reason required (what was reviewed)' } };
  const existing = await ctx.db
    .prepare('SELECT id, cleared_at FROM sources WHERE id = ?')
    .bind(id)
    .first<{ id: string; cleared_at: string | null }>();
  if (!existing) return { status: 404, data: { error: 'source not found', id } };
  if (existing.cleared_at !== null) return { status: 409, data: { error: 'source already cleared', id } };
  if (ctx.dryRun) {
    return { status: 200, data: { dry_run: true, ok: true, id } };
  }
  await ctx.db.batch([
    ctx.db.prepare("UPDATE sources SET cleared_at = datetime('now'), notes = ? WHERE id = ? AND cleared_at IS NULL").bind(notes, id),
    auditStmt(ctx, 'sources.clear_rights', id, { notes }),
  ]);
  return { status: 200, data: { id, cleared: true } };
}

type BlogLocaleInput = {
  country: string;
  lang: string;
  title: string;
  slug: string;
  excerpt: string | null;
  body: string;
};

function validateBlogLocales(raw: unknown): { ok: true; locales: BlogLocaleInput[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: 'non-empty locales array required' };
  const seen = new Set<string>();
  const out: BlogLocaleInput[] = [];
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return { ok: false, error: 'each locale must be an object' };
    const l = entry as Record<string, unknown>;
    const country = str(l['country'], 8);
    const lang = str(l['lang'], 8);
    const title = str(l['title'], MAX_LEN.title);
    const body = str(l['body'], MAX_LEN.body);
    const excerpt = l['excerpt'] === undefined || l['excerpt'] === null ? null : str(l['excerpt'], MAX_LEN.excerpt);
    if (!country || !getCountry(country)) return { ok: false, error: 'unknown country' };
    if (!lang || !localesFor(country).includes(lang)) return { ok: false, error: `locale ${lang ?? ''} not enabled for ${country}` };
    if (!title) return { ok: false, error: 'title required (max 200 chars)' };
    if (!body) return { ok: false, error: 'body required (max 20000 chars)' };
    if (l['excerpt'] !== undefined && l['excerpt'] !== null && !excerpt) return { ok: false, error: 'invalid excerpt' };
    const slug =
      l['slug'] === undefined ? slugify(title as string) : typeof l['slug'] === 'string' ? l['slug'] : '';
    if (!SLUG_PATTERN.test(slug)) return { ok: false, error: 'slug must match slug pattern' };
    const key = `${country}:${lang}`;
    if (seen.has(key)) return { ok: false, error: 'duplicate country+lang locale' };
    seen.add(key);
    out.push({ country, lang, title, slug, excerpt, body });
  }
  return { ok: true, locales: out };
}

async function callBlogList(db: D1Database, args: Record<string, unknown>): Promise<CallResult> {
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const col of ['country', 'lang', 'status'] as const) {
    const v = args[col];
    if (typeof v === 'string' && v) {
      conds.push(`bl.${col} = ?`);
      params.push(v);
    }
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await db
    .prepare(
      `SELECT bl.post_id AS id, bl.country, bl.lang, bl.slug, bl.title, bl.excerpt, bl.status,
              b.author, b.created_at, b.updated_at
       FROM blog_post_locales bl JOIN blog_posts b ON b.id = bl.post_id
       ${where} ORDER BY b.created_at DESC LIMIT ?`,
    )
    .bind(...params, limitArg(args['limit']))
    .all();
  return { status: 200, data: { posts: rows.results } };
}

async function callBlogGet(db: D1Database, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  if (!id) return { status: 400, data: { error: 'id required' } };
  const post = await db.prepare('SELECT * FROM blog_posts WHERE id = ?').bind(id).first();
  if (!post) return { status: 404, data: { error: 'blog post not found', id } };
  const locales = await db.prepare('SELECT * FROM blog_post_locales WHERE post_id = ?').bind(id).all();
  return { status: 200, data: { post, locales: locales.results } };
}

async function callBlogCreateDraft(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const author = str(args['author'], MAX_LEN.author);
  if (!author) return { status: 400, data: { error: 'author required (max 100 chars)' } };
  const rawLocales = args['locales'];
  if (Array.isArray(rawLocales) && rawLocales.length > MAX_LOCALES) {
    return { status: 400, data: { error: `at most ${MAX_LOCALES} locales per call` } };
  }
  const validated = validateBlogLocales(args['locales']);
  if (!validated.ok) return { status: 400, data: { error: validated.error } };
  if (ctx.dryRun) {
    return { status: 200, data: { dry_run: true, ok: true, locales: validated.locales.length } };
  }
  const id = newId();
  const statements = [
    ctx.db.prepare('INSERT INTO blog_posts (id, author) VALUES (?, ?)').bind(id, author),
    ...validated.locales.map((l) =>
      ctx.db
        .prepare(
          'INSERT INTO blog_post_locales (post_id, country, lang, title, slug, excerpt, body, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, l.country, l.lang, l.title, l.slug, l.excerpt, l.body, 'draft'),
    ),
    // Audit in the same atomic batch as the write.
    auditStmt(ctx, 'blog.create_draft', id, { locales: validated.locales.length }),
  ];
  try {
    await ctx.db.batch(statements);
  } catch (e) {
    if (String(e).includes('UNIQUE constraint')) {
      return { status: 409, data: { error: 'a locale with this country/lang/slug already exists' } };
    }
    throw e;
  }
  return { status: 201, data: { id, status: 'draft', locales: validated.locales.length } };
}

async function callBlogUpdateDraft(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const locales = args['locales'];
  if (!id || !Array.isArray(locales) || locales.length === 0) {
    return { status: 400, data: { error: 'id and non-empty locales array required' } };
  }
  if (locales.length > MAX_LOCALES) return { status: 400, data: { error: `at most ${MAX_LOCALES} locales per call` } };
  // Pass 1: validate every locale before any write; a multi-locale call never
  // applies partially.
  type Planned = { key: string; stmt: D1PreparedStatement };
  const planned: Planned[] = [];
  for (const entry of locales as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const l = entry as Record<string, unknown>;
    const country = str(l['country'], 8);
    const lang = str(l['lang'], 8);
    if (!country || !lang) return { status: 400, data: { error: 'each locale needs country and lang' } };
    const existing = await ctx.db
      .prepare('SELECT status FROM blog_post_locales WHERE post_id = ? AND country = ? AND lang = ?')
      .bind(id, country, lang)
      .first<{ status: string }>();
    if (!existing) return { status: 404, data: { error: 'locale not found', id, country, lang } };
    if (existing.status !== 'draft') {
      return { status: 409, data: { error: 'only draft locales are editable', country, lang, status: existing.status } };
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    if (l['title'] !== undefined) {
      const title = str(l['title'], MAX_LEN.title);
      if (!title) return { status: 400, data: { error: 'invalid title' } };
      sets.push('title = ?');
      params.push(title);
    }
    if (l['excerpt'] !== undefined) {
      const excerpt = l['excerpt'] === null ? null : str(l['excerpt'], MAX_LEN.excerpt);
      if (l['excerpt'] !== null && !excerpt) return { status: 400, data: { error: 'invalid excerpt' } };
      sets.push('excerpt = ?');
      params.push(excerpt);
    }
    if (l['body'] !== undefined) {
      const body = str(l['body'], MAX_LEN.body);
      if (!body) return { status: 400, data: { error: 'invalid body' } };
      sets.push('body = ?');
      params.push(body);
    }
    if (!sets.length) continue;
    planned.push({
      key: `${country}/${lang}`,
      stmt: ctx.db
        .prepare(`UPDATE blog_post_locales SET ${sets.join(', ')} WHERE post_id = ? AND country = ? AND lang = ?`)
        .bind(...params, id, country, lang),
    });
  }
  const updated = planned.map((pl) => pl.key);
  if (ctx.dryRun) return { status: 200, data: { dry_run: true, ok: true, id, updated } };
  if (planned.length) {
    // Content mutation, updated_at bump and audit row commit in one batch.
    await ctx.db.batch([
      ...planned.map((pl) => pl.stmt),
      ctx.db.prepare("UPDATE blog_posts SET updated_at = datetime('now') WHERE id = ?").bind(id),
      auditStmt(ctx, 'blog.update_draft', id, { updated }),
    ]);
  }
  return { status: 200, data: { id, updated } };
}

// --- Dispatch -----------------------------------------------------------------

async function callTool(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<CallResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { status: 404, data: { error: `tool '${name}' not registered` } };
  if (ROLE_RANK[ctx.role] < ROLE_RANK[tool.role]) {
    return {
      status: 403,
      data: { error: 'insufficient role', tool: name, needs: tool.role, has: ctx.role },
    };
  }
  // Every write commits content + audit in one D1 batch, so an in-process
  // failure means nothing was written. This guarantee covers the D1 failure
  // only: a client that saw a transport timeout cannot tell committed from
  // uncommitted and must re-check state (recipes.get/list) before retrying.
  try {
    if (await targetsPrivateUserDraft(ctx, name, args)) return { status: 404, data: { error: 'not found' } };
    return await dispatch(ctx, name, args);
  } catch {
    return {
      status: 500,
      data: {
        error: 'write failed before commit; content and audit are atomic, so nothing was written and this call is safe to retry',
        hint: 'if the request failed at the transport level (timeout, no response), re-check state with recipes.get/list before retrying - the write may have committed',
      },
    };
  }
}

// --- Community kitchen-test reports (migration 0008) ---------------------------
// Reports are a queue only: nothing a cook submits changes the site until an
// admin approves here. Approval stamps tested_at/tested_by; rejection hides.

async function callListTestReports(db: D1Database, args: Record<string, unknown>): Promise<CallResult> {
  const status = str(args['status'], 16) || 'pending';
  if (status !== 'pending' && status !== 'approved' && status !== 'rejected') {
    return { status: 400, data: { error: 'status must be pending, approved or rejected' } };
  }
  const rows = await db
    .prepare(
      `SELECT tr.id, tr.recipe_id, tr.note, tr.status, tr.created_at, tr.moderated_at, tr.moderated_by,
              tr.image_r2_key IS NOT NULL AS has_photo, tr.image_mime, tr.image_bytes, tr.image_width, tr.image_height, tr.image_id,
              u.display_name AS cook_name, MIN(l.title) AS recipe_title
       FROM recipe_test_reports tr
       JOIN users u ON u.id = tr.user_id
       LEFT JOIN recipe_locales l ON l.recipe_id = tr.recipe_id AND l.status = 'published'
       WHERE tr.status = ?
       GROUP BY tr.id
       ORDER BY tr.created_at ASC LIMIT 200`,
    )
    .bind(status)
    .all();
  return { status: 200, data: { reports: rows.results } };
}

async function callModerateTestReport(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const decision = str(args['decision'], 16);
  if (!id || (decision !== 'approve' && decision !== 'reject')) {
    return { status: 400, data: { error: 'id and decision (approve|reject) are required' } };
  }
  if (ctx.dryRun) {
    const row = await ctx.db.prepare("SELECT 1 AS x FROM recipe_test_reports WHERE id = ? AND status = 'pending'").bind(id).first();
    return row
      ? { status: 200, data: { dry_run: true, ok: true, id, decision } }
      : { status: 409, data: { error: 'report not found or already moderated', id } };
  }
  const now = new Date().toISOString();
  if (decision === 'approve') {
    const report = await ctx.db
      .prepare(
        `SELECT tr.id, tr.recipe_id, tr.image_r2_key, tr.image_mime, tr.image_bytes, tr.image_width, tr.image_height,
                COALESCE(u.display_name, 'A 2yolks cook') AS cook_name
         FROM recipe_test_reports tr
         JOIN users u ON u.id = tr.user_id
         WHERE tr.id = ? AND tr.status = 'pending'`,
      )
      .bind(id)
      .first<{
        id: string;
        recipe_id: string;
        image_r2_key: string | null;
        image_mime: string | null;
        image_bytes: number | null;
        image_width: number | null;
        image_height: number | null;
        cook_name: string;
      }>();
    if (!report) return { status: 409, data: { error: 'report not found or already moderated', id } };

    const publishPhoto = args['publishPhoto'] !== false && Boolean(report.image_r2_key);
    let imageId: string | null = null;
    let asHero = false;
    let destKey: string | null = null;
    if (publishPhoto) {
      if (!ctx.images) return { status: 503, data: { error: 'image storage is not configured on this worker' } };
      const obj = await ctx.images.get(report.image_r2_key!);
      if (!obj || !obj.body) return { status: 409, data: { error: 'report photo bytes missing from storage', id } };
      const photoBytes = new Uint8Array(await new Response(obj.body).arrayBuffer());
      const ext = report.image_mime === 'image/png' ? 'png' : report.image_mime === 'image/webp' ? 'webp' : 'jpg';
      imageId = newId();
      destKey = `recipes/${report.recipe_id}/${imageId}.${ext}`;
      const existingHero = await ctx.db
        .prepare("SELECT id FROM recipe_images WHERE recipe_id = ? AND kind = 'hero' AND cleared_at IS NOT NULL LIMIT 1")
        .bind(report.recipe_id)
        .first();
      asHero = args['promoteAsHero'] === true || !existingHero;
      await ctx.images.put(destKey, photoBytes, { httpMetadata: { contentType: report.image_mime ?? 'image/jpeg' } });
    }

    // Status flip, recipe tested stamp, optional photo promotion and audit commit
    // in one batch: a failure writes nothing, so the call is safe to retry.
    const res = await ctx.db.batch([
      ctx.db
        .prepare("UPDATE recipe_test_reports SET status = 'approved', moderated_at = ?, moderated_by = ?, image_id = ? WHERE id = ? AND status = 'pending'")
        .bind(now, ctx.actor, imageId, id),
      // The first approved report stamps the recipe; later approvals corroborate only.
      // The stamp re-reads the report's status inside the same transaction, so an
      // approve on a report the flip did not move (already rejected/approved)
      // cannot mark the recipe tested.
      ctx.db
        .prepare(
          `UPDATE recipes SET
             tested_at = (SELECT tr.created_at FROM recipe_test_reports tr WHERE tr.id = ?),
             tested_by = (SELECT COALESCE(u.display_name, 'A 2yolks cook') FROM recipe_test_reports tr JOIN users u ON u.id = tr.user_id WHERE tr.id = ?)
           WHERE id = (SELECT tr.recipe_id FROM recipe_test_reports tr WHERE tr.id = ?) AND tested_at IS NULL
             AND (SELECT tr.status FROM recipe_test_reports tr WHERE tr.id = ?) = 'approved'`,
        )
        .bind(id, id, id, id),
      ...(publishPhoto && imageId && destKey
        ? [
            ctx.db
              .prepare(
                `INSERT INTO recipe_images (id, recipe_id, kind, step_index, r2_key, mime, bytes, width, height, style, source_name, source_url, license, cleared_at)
                 SELECT ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'photo', ?, 'https://2yolks.com/how-we-test', 'user-original', datetime('now')
                 WHERE (SELECT status FROM recipe_test_reports WHERE id = ?) = 'approved'`,
              )
              .bind(
                imageId,
                report.recipe_id,
                asHero ? 'hero' : 'step',
                destKey,
                report.image_mime ?? 'image/jpeg',
                report.image_bytes ?? 0,
                report.image_width,
                report.image_height,
                report.cook_name,
                id,
              ),
            ...(asHero
              ? [
                  ctx.db
                    .prepare("UPDATE recipes SET image_key = ? WHERE id = ? AND EXISTS (SELECT 1 FROM recipe_test_reports WHERE id = ? AND status = 'approved')")
                    .bind(destKey, report.recipe_id, id),
                ]
              : []),
          ]
        : []),
      auditStmt(ctx, 'recipes.moderate_test_report', id, {
        decision: 'approve',
        ...(imageId ? { image_id: imageId, promoted_hero: asHero } : {}),
      }),
    ]);
    if (res[0]!.meta.changes !== 1) return { status: 409, data: { error: 'report not found or already moderated', id } };
    return { status: 200, data: { id, status: 'approved', ...(imageId ? { image_id: imageId, promoted_hero: asHero } : {}) } };
  }
  const res = await ctx.db.batch([
    ctx.db.prepare("UPDATE recipe_test_reports SET status = 'rejected', moderated_at = ?, moderated_by = ? WHERE id = ? AND status = 'pending'").bind(now, ctx.actor, id),
    auditStmt(ctx, 'recipes.moderate_test_report', id, { decision: 'reject' }),
  ]);
  if (res[0]!.meta.changes !== 1) return { status: 409, data: { error: 'report not found or already moderated', id } };
  return { status: 200, data: { id, status: 'rejected' } };
}

// --- Contributor draft cover photos (migration 0012) -------------------------

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(bin);
}

async function planDraftPhotoApproval(
  ctx: CallCtx,
  recipeId: string,
): Promise<{
  error?: CallResult;
  stmts?: D1PreparedStatement[];
  imageId?: string;
  destKey?: string;
  privateR2Key?: string;
}> {
  const dp = await ctx.db
    .prepare(
      `SELECT dp.id, dp.recipe_id, dp.r2_key, dp.mime, dp.bytes, dp.width, dp.height,
              COALESCE(r.author_name, u.display_name, 'A 2yolks cook') AS credit_name
       FROM draft_photos dp
       JOIN recipes r ON r.id = dp.recipe_id
       LEFT JOIN users u ON u.id = dp.user_id
       WHERE dp.recipe_id = ? AND dp.status = 'pending' LIMIT 1`,
    )
    .bind(recipeId)
    .first<{
      id: string;
      recipe_id: string;
      r2_key: string;
      mime: string;
      bytes: number;
      width: number;
      height: number;
      credit_name: string;
    }>();
  if (!dp) return { error: { status: 404, data: { error: 'no pending draft photo', id: recipeId } } };
  if (!ctx.images) return { error: { status: 503, data: { error: 'image storage is not configured on this worker' } } };
  const obj = await ctx.images.get(dp.r2_key);
  if (!obj || !obj.body) return { error: { status: 409, data: { error: 'draft photo bytes missing from storage', id: recipeId } } };
  const photoBytes = new Uint8Array(await new Response(obj.body).arrayBuffer());
  const ext = dp.mime === 'image/png' ? 'png' : dp.mime === 'image/webp' ? 'webp' : 'jpg';
  const imageId = newId();
  const destKey = `recipes/${recipeId}/${imageId}.${ext}`;
  await ctx.images.put(destKey, photoBytes, { httpMetadata: { contentType: dp.mime } });
  const now = new Date().toISOString();
  return {
    imageId,
    destKey,
    privateR2Key: dp.r2_key,
    stmts: [
      ctx.db
        .prepare(
          `INSERT INTO recipe_images (id, recipe_id, kind, step_index, r2_key, mime, bytes, width, height, style, source_name, source_url, license, cleared_at)
           SELECT ?, ?, 'hero', NULL, ?, ?, ?, ?, ?, 'photo', ?, 'https://2yolks.com/', 'user-original', datetime('now')
           WHERE EXISTS (SELECT 1 FROM draft_photos WHERE id = ? AND status = 'pending')`,
        )
        .bind(imageId, recipeId, destKey, dp.mime, dp.bytes, dp.width, dp.height, dp.credit_name, dp.id),
      ctx.db
        .prepare("UPDATE recipes SET image_key = ? WHERE id = ? AND EXISTS (SELECT 1 FROM draft_photos WHERE id = ? AND status = 'pending')")
        .bind(destKey, recipeId, dp.id),
      ctx.db
        .prepare("UPDATE draft_photos SET status = 'approved', moderated_at = ?, moderated_by = ?, image_id = ? WHERE id = ? AND status = 'pending'")
        .bind(now, ctx.actor, imageId, dp.id),
    ],
  };
}

async function callGetDraftPhoto(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  if (!id) return { status: 400, data: { error: 'id required' } };
  const dp = await ctx.db
    .prepare("SELECT id, recipe_id, r2_key, mime, bytes, width, height, created_at FROM draft_photos WHERE recipe_id = ? AND status = 'pending' LIMIT 1")
    .bind(id)
    .first<{ id: string; recipe_id: string; r2_key: string; mime: string; bytes: number; width: number; height: number; created_at: string }>();
  if (!dp) return { status: 404, data: { error: 'no pending draft photo', id } };
  if (!ctx.images) return { status: 503, data: { error: 'image storage is not configured on this worker' } };
  const obj = await ctx.images.get(dp.r2_key);
  if (!obj || !obj.body) return { status: 404, data: { error: 'draft photo bytes missing from storage', id } };
  const bytes = new Uint8Array(await new Response(obj.body).arrayBuffer());
  return {
    status: 200,
    data: {
      id: dp.id,
      recipe_id: dp.recipe_id,
      mime: dp.mime,
      bytes: dp.bytes,
      width: dp.width,
      height: dp.height,
      created_at: dp.created_at,
      image_base64: toBase64(bytes),
    },
  };
}

async function callModerateDraftPhoto(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const decision = str(args['decision'], 16);
  if (!id || (decision !== 'approve' && decision !== 'reject')) {
    return { status: 400, data: { error: 'id and decision (approve|reject) are required' } };
  }
  const existing = await ctx.db
    .prepare("SELECT id, r2_key FROM draft_photos WHERE recipe_id = ? AND status = 'pending' LIMIT 1")
    .bind(id)
    .first<{ id: string; r2_key: string }>();
  if (!existing) return { status: 409, data: { error: 'no pending draft photo', id } };
  if (ctx.dryRun) return { status: 200, data: { dry_run: true, ok: true, id, photo_id: existing.id, decision } };

  const now = new Date().toISOString();
  if (decision === 'approve') {
    const plan = await planDraftPhotoApproval(ctx, id);
    if (plan.error) return plan.error;
    try {
      await ctx.db.batch([
        ...plan.stmts!,
        auditStmt(ctx, 'recipes.moderate_draft_photo', id, { decision: 'approve', photo_id: existing.id, image_id: plan.imageId }),
      ]);
    } catch (e) {
      if (plan.destKey && ctx.images) await ctx.images.delete(plan.destKey).catch(() => {});
      throw e;
    }
    if (plan.privateR2Key && ctx.images) await ctx.images.delete(plan.privateR2Key).catch(() => {});
    return { status: 200, data: { id, status: 'approved', photo_id: existing.id, image_id: plan.imageId } };
  }

  await ctx.db.batch([
    ctx.db
      .prepare("UPDATE draft_photos SET status = 'rejected', moderated_at = ?, moderated_by = ? WHERE id = ? AND status = 'pending'")
      .bind(now, ctx.actor, existing.id),
    auditStmt(ctx, 'recipes.moderate_draft_photo', id, { decision: 'reject', photo_id: existing.id }),
  ]);
  if (ctx.images) await ctx.images.delete(existing.r2_key).catch(() => {});
  return { status: 200, data: { id, status: 'rejected', photo_id: existing.id } };
}

// --- Contributor review feedback & author notices (S8, migration 0013) -------

async function notifyAuthor(
  ctx: CallCtx,
  opts: {
    recipeId: string;
    userId: string;
    lang: string | null;
    kind: 'needs_changes' | 'declined' | 'published';
    note?: string | null;
    title?: string;
    livePath?: string | null;
  },
): Promise<'sent' | 'skipped_budget' | 'skipped_no_mail' | 'failed' | null> {
  const userRow = await ctx.db.prepare('SELECT email FROM users WHERE id = ?').bind(opts.userId).first<{ email: string }>();
  if (!userRow?.email) return null;
  let title = opts.title ?? '';
  if (!title) {
    const loc = await ctx.db.prepare('SELECT title FROM recipe_locales WHERE recipe_id = ? LIMIT 1').bind(opts.recipeId).first<{ title: string }>();
    title = loc?.title ?? 'Recipe';
  }
  const noticeStatus = await sendAuthorReviewNotice(ctx.mailEnv ?? {}, ctx.db, {
    email: userRow.email,
    lang: opts.lang,
    kind: opts.kind,
    title,
    recipeId: opts.recipeId,
    note: opts.note,
    livePath: opts.livePath,
  });
  await ctx.db
    .prepare('UPDATE recipes SET review_notice = ?, review_notice_at = ? WHERE id = ?')
    .bind(noticeStatus, new Date().toISOString(), opts.recipeId)
    .run();
  return noticeStatus;
}

async function checkReviewableUserRecipe(db: D1Database, id: string): Promise<
  | { ok: true; ownerUserId: string; notifyLang: string | null }
  | { ok: false; err: CallResult }
> {
  const r = await db
    .prepare('SELECT id, owner_user_id, submitted_at, removed_by_user_at, notify_lang FROM recipes WHERE id = ?')
    .bind(id)
    .first<{ id: string; owner_user_id: string | null; submitted_at: string | null; removed_by_user_at: string | null; notify_lang: string | null }>();
  if (!r || !r.owner_user_id) {
    return { ok: false, err: { status: 404, data: { error: 'submitted user recipe not found', id } } };
  }
  if (r.removed_by_user_at) {
    return { ok: false, err: { status: 409, data: { error: 'recipe was removed by author', id } } };
  }
  if (!r.submitted_at) {
    return { ok: false, err: { status: 409, data: { error: 'recipe is not currently submitted for review', id } } };
  }
  const pub = await db.prepare("SELECT 1 AS x FROM recipe_locales WHERE recipe_id = ? AND status = 'published' LIMIT 1").bind(id).first();
  if (pub) {
    return { ok: false, err: { status: 409, data: { error: 'recipe is already published', id } } };
  }
  const rej = await db.prepare("SELECT 1 AS x FROM recipe_locales WHERE recipe_id = ? AND status = 'rejected' LIMIT 1").bind(id).first();
  if (rej) {
    return { ok: false, err: { status: 409, data: { error: 'recipe was already declined', id } } };
  }
  return { ok: true, ownerUserId: r.owner_user_id, notifyLang: r.notify_lang };
}

async function callRequestChanges(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const note = str(args['note'], 1500)?.trim() ?? '';
  if (!id || !note) return { status: 400, data: { error: 'id and non-empty note are required' } };
  const target = await checkReviewableUserRecipe(ctx.db, id);
  if (!target.ok) return target.err;
  if (ctx.dryRun) {
    return { status: 200, data: { dry_run: true, ok: true, id, would_set: 'needs_changes', note } };
  }
  const now = new Date().toISOString();
  await ctx.db.batch([
    ctx.db
      .prepare(
        "UPDATE recipes SET review_status = 'needs_changes', review_note = ?, reviewed_at = ?, reviewed_by = ?, submitted_at = NULL, attested_at = NULL WHERE id = ? AND owner_user_id IS NOT NULL AND submitted_at IS NOT NULL",
      )
      .bind(note, now, ctx.actor, id),
    auditStmt(ctx, 'recipes.request_changes', id, { note }),
  ]);
  const reviewNotice = await notifyAuthor(ctx, {
    recipeId: id,
    userId: target.ownerUserId,
    lang: target.notifyLang,
    kind: 'needs_changes',
    note,
  });
  return {
    status: 200,
    data: { id, review_status: 'needs_changes', review_note: note, ...(reviewNotice ? { review_notice: reviewNotice } : {}) },
  };
}

async function callDeclineRecipe(ctx: CallCtx, args: Record<string, unknown>): Promise<CallResult> {
  const id = str(args['id'], 64);
  const reason = str(args['reason'], 1500)?.trim() ?? '';
  if (!id || !reason) return { status: 400, data: { error: 'id and non-empty reason are required' } };
  const target = await checkReviewableUserRecipe(ctx.db, id);
  if (!target.ok) return target.err;
  if (ctx.dryRun) {
    return { status: 200, data: { dry_run: true, ok: true, id, would_set: 'declined', reason } };
  }
  const pendingPhotos = await ctx.db
    .prepare("SELECT r2_key FROM draft_photos WHERE recipe_id = ? AND status = 'pending'")
    .bind(id)
    .all<{ r2_key: string }>();
  const now = new Date().toISOString();
  await ctx.db.batch([
    ctx.db
      .prepare(
        "UPDATE recipes SET review_status = 'declined', review_note = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ? AND owner_user_id IS NOT NULL AND submitted_at IS NOT NULL",
      )
      .bind(reason, now, ctx.actor, id),
    ctx.db
      .prepare("UPDATE recipe_locales SET status = 'rejected' WHERE recipe_id = ? AND status = 'draft'")
      .bind(id),
    ctx.db
      .prepare("UPDATE draft_photos SET status = 'rejected', moderated_at = ?, moderated_by = ? WHERE recipe_id = ? AND status = 'pending'")
      .bind(now, ctx.actor, id),
    auditStmt(ctx, 'recipes.decline', id, { reason }),
  ]);
  if (ctx.images && pendingPhotos.results.length) {
    await Promise.all(pendingPhotos.results.map((p) => ctx.images!.delete(p.r2_key).catch(() => {})));
  }
  const reviewNotice = await notifyAuthor(ctx, {
    recipeId: id,
    userId: target.ownerUserId,
    lang: target.notifyLang,
    kind: 'declined',
    note: reason,
  });
  return {
    status: 200,
    data: { id, review_status: 'declined', review_note: reason, ...(reviewNotice ? { review_notice: reviewNotice } : {}) },
  };
}

async function dispatch(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<CallResult> {
  switch (name) {
    case 'recipes.list':
      return callRecipesList(ctx.db, ctx.role, args);
    case 'recipes.get':
      return callRecipesGet(ctx.db, ctx.role, args);
    case 'sources.list':
      return callSourcesList(ctx.db, ctx.role);
    case 'search.gap_logs':
      return callSearchGapLogs(ctx.db, args);
    case 'recipes.create_draft':
      return callRecipesCreateDraft(ctx, args);
    case 'recipes.update_draft':
      return callRecipesUpdateDraft(ctx, args);
    case 'recipes.add_locale':
      return callRecipesAddLocale(ctx, args);
    case 'recipes.translate_locale':
      return callRecipesTranslateLocale(ctx, args);
    case 'translations.mark_reviewed':
      return callMarkReviewed(ctx, args);
    case 'recipes.publish':
      return callStatusChange(ctx, args, 'recipe', 'published');
    case 'recipes.request_changes':
      return callRequestChanges(ctx, args);
    case 'recipes.decline':
      return callDeclineRecipe(ctx, args);
    case 'recipes.unpublish':
      return callStatusChange(ctx, args, 'recipe', 'draft');
    case 'recipes.list_test_reports':
      return callListTestReports(ctx.db, args);
    case 'recipes.moderate_test_report':
      return callModerateTestReport(ctx, args);
    case 'recipes.get_draft_photo':
      return callGetDraftPhoto(ctx, args);
    case 'recipes.moderate_draft_photo':
      return callModerateDraftPhoto(ctx, args);
    case 'sources.update':
      return callSourcesUpdate(ctx, args);
    case 'recipes.set_credit':
      return callSetCredit(ctx, args);
    case 'sources.clear_rights':
      return callSourcesClearRights(ctx, args);
    case 'recipes.set_image':
      return callRecipesSetImage(ctx, args);
    case 'blog.list':
      return callBlogList(ctx.db, args);
    case 'blog.get':
      return callBlogGet(ctx.db, args);
    case 'blog.create_draft':
      return callBlogCreateDraft(ctx, args);
    case 'blog.update_draft':
      return callBlogUpdateDraft(ctx, args);
    case 'blog.publish':
      return callStatusChange(ctx, args, 'blog', 'published');
    case 'blog.unpublish':
      return callStatusChange(ctx, args, 'blog', 'draft');
    default:
      return { status: 404, data: { error: `tool '${name}' not registered` } };
  }
}

// --- HTTP routes --------------------------------------------------------------

export const mcpApp = new Hono<{ Bindings: McpBindings }>();

mcpApp.get('/tools', async (c) => {
  const auth = await resolveAuth(c);
  if (!auth.ok) return c.json(auth.body, auth.status as 401);
  const tools = TOOLS.filter((t) => ROLE_RANK[auth.role] >= ROLE_RANK[t.role]);
  return c.json({ server: '2yolks-mcp', version: 1, role: auth.role, tools });
});

async function handleRpc(c: Context<{ Bindings: McpBindings }>) {
  const auth = await resolveAuth(c);
  if (!auth.ok) return c.json(auth.body, auth.status as 401);
  const declaredLength = Number(c.req.header('content-length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return c.json({ error: 'request too large', max_bytes: MAX_BODY_BYTES }, 413);
  }
  let body: Record<string, unknown>;
  try {
    const raw = await c.req.text();
    if (raw.length > MAX_BODY_BYTES) {
      return c.json({ error: 'request too large', max_bytes: MAX_BODY_BYTES }, 413);
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('bad');
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json(rpcError(null, -32600, 'Invalid Request: single JSON-RPC object expected'), 400);
  }

  const callCtx = {
    db: c.env.DB,
    role: auth.role,
    actor: auth.actor,
    declaredCaller: auth.declared,
    translationReviewEnabled: Boolean(c.env.MCP_TRANSLATION_REVIEW),
    images: c.env.IMAGES,
    geminiApiKey: c.env.GEMINI_API_KEY,
    mailEnv: {
      RESEND_API_KEY: c.env.RESEND_API_KEY,
      RESEND_FROM: c.env.RESEND_FROM,
      CANONICAL_ORIGIN: c.env.CANONICAL_ORIGIN,
    },
  };

  // Write semantics are identical on both wire shapes: an explicit
  // dryRun/dry_run flag wins; otherwise a write tool executes only when the
  // call carries confirmed: true, and dry-runs otherwise. Reads always
  // execute. Every write commits its audit row in the same D1 batch as the
  // content mutation, so a successful response always means audited.
  const dryFlag = (v: unknown) => (v === undefined ? undefined : v !== false);
  const resolveDryRun = (
    tool: ToolDef,
    confirmed: boolean,
    ...flags: unknown[]
  ): boolean => {
    for (const f of flags) {
      const d = dryFlag(f);
      if (d !== undefined) return d;
    }
    return tool.role === 'viewer' ? false : !confirmed;
  };

  // Shorthand wire shape used by the directory MCP clients:
  // { name | tool, arguments | input | params, dryRun?, confirmed? }.
  if (body['jsonrpc'] !== '2.0' && typeof body['method'] !== 'string') {
    const rawName = typeof body['name'] === 'string' ? body['name'] : typeof body['tool'] === 'string' ? body['tool'] : undefined;
    const tool = rawName ? TOOLS.find((t) => t.name === rawName) : undefined;
    if (!tool) {
      return c.json({ error: 'not-registered' }, 404);
    }
    const rawArgs =
      typeof body['arguments'] === 'object' && body['arguments'] !== null && !Array.isArray(body['arguments'])
        ? (body['arguments'] as Record<string, unknown>)
        : typeof body['input'] === 'object' && body['input'] !== null && !Array.isArray(body['input'])
          ? (body['input'] as Record<string, unknown>)
          : typeof body['params'] === 'object' && body['params'] !== null && !Array.isArray(body['params'])
            ? (body['params'] as Record<string, unknown>)
            : {};
    const confirmed = body['confirmed'] === true || rawArgs['confirmed'] === true;
    const dryRun = resolveDryRun(tool, confirmed, body['dryRun'], body['dry_run'], rawArgs['dryRun'], rawArgs['dry_run']);
    const result = await callTool({ ...callCtx, dryRun }, tool.name, rawArgs);
    return c.json(result.data as Record<string, unknown>, result.status as 200);
  }

  // JSON-RPC 2.0 envelope.
  const id = body['id'] ?? null;
  const method = typeof body['method'] === 'string' ? body['method'] : '';
  const params =
    typeof body['params'] === 'object' && body['params'] !== null && !Array.isArray(body['params'])
      ? (body['params'] as Record<string, unknown>)
      : {};

  if (method === 'initialize') {
    return c.json(
      rpcResult(id, {
        protocolVersion: '2025-03-26',
        serverInfo: { name: '2yolks-mcp', version: '1' },
        capabilities: { tools: {} },
      }),
    );
  }
  if (method === 'notifications/initialized' || method === 'ping') {
    return c.json(rpcResult(id, { ok: true }));
  }
  if (method === 'tools/list') {
    const tools = TOOLS.filter((t) => ROLE_RANK[auth.role] >= ROLE_RANK[t.role]);
    // AXI budget trimming: detail:'compact' drops the bulky inputSchema
    // (name, description, role and required fields stay). Full schemas
    // remain the default and per tool via tools/describe.
    if (params['detail'] === 'compact') {
      const compact = tools.map((t) => {
        const required = (t.inputSchema as { required?: string[] }).required;
        return {
          name: t.name,
          description: t.description,
          role: t.role,
          ...(required && required.length > 0 ? { required } : {}),
        };
      });
      return c.json(rpcResult(id, { tools: compact }));
    }
    return c.json(rpcResult(id, { tools }));
  }
  if (method === 'tools/describe' || method === 'tools/get') {
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const found = TOOLS.find((t) => t.name === name);
    if (!found || ROLE_RANK[auth.role] < ROLE_RANK[found.role]) {
      return c.json(rpcError(id, -32601, `Tool '${name}' not found`), 404);
    }
    return c.json(rpcResult(id, { tool: found }));
  }
  if (method === 'tools/call') {
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const args =
      typeof params['arguments'] === 'object' && params['arguments'] !== null && !Array.isArray(params['arguments'])
        ? (params['arguments'] as Record<string, unknown>)
        : {};
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return c.json(rpcError(id, -32601, `Tool '${name}' not registered`), 404);
    const confirmed = params['confirmed'] === true || args['confirmed'] === true;
    const dryRun = resolveDryRun(tool, confirmed, args['dryRun'], args['dry_run'], params['dryRun'], params['dry_run']);
    const result = await callTool({ ...callCtx, dryRun }, name, args);
    if (result.status >= 400) {
      return c.json(toolText(id, result.data, true), 200);
    }
    return c.json(
      toolText(id, result.data, false, {
        format: requestedFormat(args),
        fields: parseFieldsArg(args['fields']),
      }),
      200,
    );
  }
  return c.json(rpcError(id, -32601, `Method '${method}' not found`), 404);
}

mcpApp.post('/', handleRpc);
mcpApp.post('/tools', handleRpc);

/** Public discovery metadata. Origin is pinned, never taken from an untrusted Host. */
export function getMcpManifest() {
  return {
    schemaVersion: '1.0',
    name: '2yolks-mcp',
    description: 'Role-scoped recipe and blog content tools. Writes preview by default; publishing requires an admin.',
    servers: {
      '2yolks-admin': {
        url: 'https://2yolks.com/api/admin/mcp',
        toolsUrl: 'https://2yolks.com/api/admin/mcp/tools',
        transport: 'http',
        protocolVersion: '2025-03-26',
        authentication: { type: 'bearer', required: true },
        roles: ['viewer', 'editor', 'admin'],
        toolCount: TOOLS.length,
      },
    },
  };
}
