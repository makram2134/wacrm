/**
 * Save-time validation for flows.
 *
 * Run before activation (not on every draft save) — drafts are
 * intentionally allowed to be incomplete so users can save progress
 * mid-build. The builder calls these from BOTH client (so the user
 * sees issues live) and server (so a broken POST/PUT can't slip in
 * via direct API call).
 *
 * EXCEPTION — Meta's interactive hard limits (footer/header/body
 * length, button/row counts and lengths, the list image-header ban)
 * are enforced on EVERY save, draft included, via
 * `validateInteractiveLimits`. An incomplete graph is legitimate
 * work-in-progress; an over-limit config can never send — the run
 * fails at send time with no fallback (the Welcome Flow's 79-char
 * footer did exactly this on 2026-12-09). The PUT route rejects
 * such saves with 422 before touching the DB.
 *
 * Three rule categories:
 *   1. Trigger sanity — keyword flows need keywords, etc.
 *   2. Graph integrity — entry node exists, all next_node_key
 *      references resolve, no unreachable nodes, non-terminal nodes
 *      have an outgoing edge.
 *   3. Meta API limits — button title ≤20 chars, ≤3 buttons per
 *      send_buttons, ≤10 list rows total, ≤24 chars per list row
 *      title. Mirrors the runtime checks inside
 *      `src/lib/whatsapp/meta-api.ts` so save-time and send-time
 *      can never disagree.
 *
 * Issues carry enough field info that the builder can highlight the
 * exact input that triggered them. Node-scoped issues include
 * `node_key`; trigger-scoped use `scope: 'trigger'`.
 */

import { INTERACTIVE_LIMITS } from "@/lib/whatsapp/meta-api";
import { getT } from "@/lib/i18n/translate";
import { AUTO_ADVANCING_NODE_TYPES, MAX_AUTO_ADVANCING_CHAIN } from "./types";

const t = getT("Validation.flows");

export interface ValidationIssue {
  severity: "error" | "warning";
  scope: "flow" | "trigger" | "node";
  /** Stable node_key the issue is attached to, when scope === 'node'. */
  node_key?: string;
  /** Dotted path to the bad field, e.g. 'buttons.0.title'. */
  field?: string;
  message: string;
}

interface FlowInput {
  name: string;
  trigger_type: "keyword" | "first_inbound_message" | "manual";
  trigger_config: Record<string, unknown>;
  entry_node_id: string | null;
}

interface NodeInput {
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
}

export function validateFlowForActivation(
  flow: FlowInput,
  nodes: NodeInput[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  // ---- name ----
  if (!flow.name || !flow.name.trim()) {
    issues.push({
      severity: "error",
      scope: "flow",
      field: "name",
      message: t("nameRequired"),
    });
  }

  // ---- trigger ----
  issues.push(...validateTrigger(flow.trigger_type, flow.trigger_config));

  // ---- graph integrity ----
  if (!flow.entry_node_id) {
    issues.push({
      severity: "error",
      scope: "flow",
      field: "entry_node_id",
      message: t("entryRequired"),
    });
  }

  const keys = new Set(nodes.map((n) => n.node_key));
  if (nodes.length === 0) {
    issues.push({
      severity: "error",
      scope: "flow",
      message: t("needsNode"),
    });
  }

  if (flow.entry_node_id && !keys.has(flow.entry_node_id)) {
    issues.push({
      severity: "error",
      scope: "flow",
      field: "entry_node_id",
      message: t("entryMissing", { id: flow.entry_node_id }),
    });
  }

  // Duplicate node_key (the DB UNIQUE constraint catches this on save
  // too, but surfacing it client-side gives a friendlier error path).
  const seen = new Set<string>();
  for (const n of nodes) {
    if (seen.has(n.node_key)) {
      issues.push({
        severity: "error",
        scope: "node",
        node_key: n.node_key,
        message: t("duplicateNodeKey", { key: n.node_key }),
      });
    }
    seen.add(n.node_key);
  }

  // Per-node rules (Meta limits + dead-end + edge resolution).
  for (const n of nodes) {
    issues.push(...validateNode(n, keys));
  }

  // Reachability — every non-orphan node must be reachable from the
  // entry. Done after per-node validation so we don't double-report
  // when a node has bad config AND is unreachable.
  if (flow.entry_node_id && keys.has(flow.entry_node_id)) {
    const reached = reachableFromEntry(flow.entry_node_id, nodes);
    for (const n of nodes) {
      if (!reached.has(n.node_key)) {
        issues.push({
          severity: "warning",
          scope: "node",
          node_key: n.node_key,
          message: t("unreachable", { key: n.node_key }),
        });
      }
    }
  }

  for (const cycle of findAutoAdvancingCycles(nodes)) {
    issues.push({
      severity: "error",
      scope: "node",
      node_key: cycle[0],
      message: t("autoAdvanceCycle", { keys: cycle.join(", ") }),
    });
  }

  const longestChain = longestAutoAdvancingChain(nodes);
  if (longestChain && longestChain.length > MAX_AUTO_ADVANCING_CHAIN) {
    issues.push({
      severity: "error",
      scope: "node",
      node_key: longestChain.start,
      message: t("autoAdvanceChainTooLong", {
        key: longestChain.start,
        count: longestChain.length,
        max: MAX_AUTO_ADVANCING_CHAIN,
      }),
    });
  }

  return issues;
}

/**
 * Save-time gate: Meta interactive hard limits ONLY, for every node
 * in a save payload — no presence/graph rules, so drafts stay
 * saveable while incomplete. The PUT /api/flows/[id] route rejects
 * with 422 when this returns any issue, draft or live alike; the
 * same issues also surface in `validateFlowForActivation` (and so
 * in the editor's live validation panel + activation block) because
 * `validateNode` runs the same helper.
 */
export function validateInteractiveLimits(
  nodes: NodeInput[],
): ValidationIssue[] {
  return nodes.flatMap((n) => interactiveLimitIssues(n));
}

export function longestAutoAdvancingChain(
  nodes: NodeInput[],
): { start: string; length: number } | null {
  const autoNodes = new Map<string, NodeInput>();
  for (const n of nodes) {
    if (AUTO_ADVANCING_NODE_TYPES.has(n.node_type) && !autoNodes.has(n.node_key)) {
      autoNodes.set(n.node_key, n);
    }
  }
  const chainLength = new Map<string, number>();
  const inProgress = new Set<string>();
  const lengthFrom = (key: string): number => {
    const known = chainLength.get(key);
    if (known !== undefined) return known;
    if (inProgress.has(key)) return 0;
    inProgress.add(key);
    let longestNext = 0;
    for (const next of outgoingEdges(autoNodes.get(key)!)) {
      if (autoNodes.has(next)) longestNext = Math.max(longestNext, lengthFrom(next));
    }
    inProgress.delete(key);
    chainLength.set(key, longestNext + 1);
    return longestNext + 1;
  };

  let longest: { start: string; length: number } | null = null;
  for (const key of autoNodes.keys()) {
    const length = lengthFrom(key);
    if (!longest || length > longest.length) longest = { start: key, length };
  }
  return longest;
}

export function findAutoAdvancingCycles(nodes: NodeInput[]): string[][] {
  const autoNodes = new Map<string, NodeInput>();
  for (const n of nodes) {
    if (AUTO_ADVANCING_NODE_TYPES.has(n.node_type) && !autoNodes.has(n.node_key)) {
      autoNodes.set(n.node_key, n);
    }
  }
  const successors = (key: string): string[] =>
    outgoingEdges(autoNodes.get(key)!).filter((next) => autoNodes.has(next));

  const index = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  let counter = 0;

  const visit = (key: string): void => {
    index.set(key, counter);
    lowLink.set(key, counter);
    counter += 1;
    stack.push(key);
    onStack.add(key);
    for (const next of successors(key)) {
      if (!index.has(next)) {
        visit(next);
        lowLink.set(key, Math.min(lowLink.get(key)!, lowLink.get(next)!));
      } else if (onStack.has(next)) {
        lowLink.set(key, Math.min(lowLink.get(key)!, index.get(next)!));
      }
    }
    if (lowLink.get(key) !== index.get(key)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== key);
    if (component.length > 1 || successors(key).includes(key)) {
      const inNodeOrder = [...autoNodes.keys()].filter((k) => component.includes(k));
      cycles.push(inNodeOrder);
    }
  };

  for (const key of autoNodes.keys()) {
    if (!index.has(key)) visit(key);
  }
  return cycles;
}

// ============================================================
// Trigger
// ============================================================

function validateTrigger(
  trigger_type: FlowInput["trigger_type"],
  trigger_config: Record<string, unknown>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (trigger_type === "keyword") {
    const keywords = Array.isArray(trigger_config.keywords)
      ? (trigger_config.keywords as unknown[])
      : null;
    if (!keywords || keywords.length === 0) {
      issues.push({
        severity: "error",
        scope: "trigger",
        field: "trigger_config.keywords",
        message: t("keywordsRequired"),
      });
    } else {
      // Empty / whitespace-only keywords are silent no-ops at match
      // time — call them out so the user doesn't think they configured
      // a keyword that never fires.
      const blanks = keywords.filter(
        (k) => typeof k !== "string" || !k.trim(),
      ).length;
      if (blanks > 0) {
        issues.push({
          severity: "warning",
          scope: "trigger",
          field: "trigger_config.keywords",
          message: t("blankKeywords", { count: blanks }),
        });
      }
    }
  }
  // first_inbound_message / manual have no config; nothing to validate.

  return issues;
}

// ============================================================
// Meta interactive hard limits — the save-time subset
// ============================================================

/**
 * The Meta hard limits for one node: body/header/footer lengths,
 * button/row counts and title lengths, and the list image-header
 * ban. `validateFlowForActivation` AND the every-save gate
 * `validateInteractiveLimits` share this helper, so save-time and
 * send-time (`meta-api.ts`) can never disagree: every limit here
 * reads `INTERACTIVE_LIMITS` (or the same ban the sender enforces)
 * and nothing is hard-coded twice.
 *
 * Only LENGTH/COUNT limits live here — never presence or graph
 * rules. A missing title or a dangling edge is incomplete work a
 * draft may legitimately hold; an over-limit footer is a config
 * that can never send, so it is rejected even on draft saves.
 *
 * Authored text only: the engine interpolates {{vars}} at send
 * time, which can still push a field past its cap — the send-time
 * validator in meta-api.ts remains the backstop for that case.
 */
function interactiveLimitIssues(node: NodeInput): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const err = (field: string, message: string) => {
    issues.push({
      severity: "error",
      scope: "node",
      node_key: node.node_key,
      field,
      message,
    });
  };
  // "{got} chars — {over} over the limit of {max}", shared by
  // every length check so the message always names the field, the
  // actual length, the overage, and the limit.
  const overBy = (value: string, max: number) => ({
    got: value.length,
    over: value.length - max,
    max,
  });

  switch (node.node_type) {
    case "send_buttons": {
      const cfg = node.config as {
        text?: string;
        header_text?: string;
        footer_text?: string;
        buttons?: Array<{ title?: string }>;
      };
      if (cfg.text && cfg.text.length > INTERACTIVE_LIMITS.bodyMaxLength) {
        err(
          "text",
          t(
            "sendButtonsBodyTooLong",
            overBy(cfg.text, INTERACTIVE_LIMITS.bodyMaxLength),
          ),
        );
      }
      if (
        cfg.header_text &&
        cfg.header_text.length > INTERACTIVE_LIMITS.headerTextMaxLength
      ) {
        err(
          "header_text",
          t(
            "headerTooLong",
            overBy(cfg.header_text, INTERACTIVE_LIMITS.headerTextMaxLength),
          ),
        );
      }
      if (
        cfg.footer_text &&
        cfg.footer_text.length > INTERACTIVE_LIMITS.footerMaxLength
      ) {
        err(
          "footer_text",
          t(
            "footerTooLong",
            overBy(cfg.footer_text, INTERACTIVE_LIMITS.footerMaxLength),
          ),
        );
      }
      const btns = cfg.buttons ?? [];
      if (btns.length > INTERACTIVE_LIMITS.maxButtons) {
        err(
          "buttons",
          t("tooManyButtons", { max: INTERACTIVE_LIMITS.maxButtons }),
        );
      }
      btns.forEach((b, i) => {
        if (
          b.title?.trim() &&
          b.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength
        ) {
          err(
            `buttons.${i}.title`,
            t("buttonTitleTooLong", {
              n: i + 1,
              max: INTERACTIVE_LIMITS.buttonTitleMaxLength,
            }),
          );
        }
      });
      break;
    }

    case "send_list": {
      const cfg = node.config as {
        text?: string;
        header_text?: string;
        header_image_url?: string;
        footer_text?: string;
        button_label?: string;
        sections?: Array<{
          rows?: Array<{ title?: string; description?: string }>;
        }>;
      };
      if (cfg.text && cfg.text.length > INTERACTIVE_LIMITS.bodyMaxLength) {
        err(
          "text",
          t(
            "sendListBodyTooLong",
            overBy(cfg.text, INTERACTIVE_LIMITS.bodyMaxLength),
          ),
        );
      }
      if (
        cfg.header_text &&
        cfg.header_text.length > INTERACTIVE_LIMITS.headerTextMaxLength
      ) {
        err(
          "header_text",
          t(
            "headerTooLong",
            overBy(cfg.header_text, INTERACTIVE_LIMITS.headerTextMaxLength),
          ),
        );
      }
      if (
        cfg.footer_text &&
        cfg.footer_text.length > INTERACTIVE_LIMITS.footerMaxLength
      ) {
        err(
          "footer_text",
          t(
            "footerTooLong",
            overBy(cfg.footer_text, INTERACTIVE_LIMITS.footerMaxLength),
          ),
        );
      }
      // Meta only allows TEXT headers on list messages — an image
      // header is rejected at send time (#131009). The Welcome Flow
      // hit exactly this on 2026-12-08; catch it at save time.
      if (cfg.header_image_url?.trim()) {
        err("header_image_url", t("listImageHeaderNotAllowed"));
      }
      if (
        cfg.button_label?.trim() &&
        cfg.button_label.length > INTERACTIVE_LIMITS.buttonTitleMaxLength
      ) {
        err(
          "button_label",
          t(
            "listButtonLabelTooLong",
            overBy(cfg.button_label, INTERACTIVE_LIMITS.buttonTitleMaxLength),
          ),
        );
      }
      const sections = cfg.sections ?? [];
      if (sections.length > INTERACTIVE_LIMITS.maxListSections) {
        err(
          "sections",
          t("tooManySections", {
            max: INTERACTIVE_LIMITS.maxListSections,
            got: sections.length,
          }),
        );
      }
      const totalRows = sections.reduce(
        (sum, s) => sum + (s.rows?.length ?? 0),
        0,
      );
      if (totalRows > INTERACTIVE_LIMITS.maxListRowsTotal) {
        err(
          "sections",
          t("tooManyRows", { max: INTERACTIVE_LIMITS.maxListRowsTotal }),
        );
      }
      sections.forEach((section, si) => {
        (section.rows ?? []).forEach((row, ri) => {
          const field = `sections.${si}.rows.${ri}`;
          if (
            row.title?.trim() &&
            row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength
          ) {
            err(
              `${field}.title`,
              t("rowTitleTooLong", {
                n: ri + 1,
                max: INTERACTIVE_LIMITS.listRowTitleMaxLength,
              }),
            );
          }
          if (
            row.description &&
            row.description.length >
              INTERACTIVE_LIMITS.listRowDescriptionMaxLength
          ) {
            err(
              `${field}.description`,
              t("rowDescriptionTooLong", {
                n: ri + 1,
                max: INTERACTIVE_LIMITS.listRowDescriptionMaxLength,
              }),
            );
          }
        });
      });
      break;
    }

    case "send_media": {
      const cfg = node.config as { media_type?: string; caption?: string };
      // Caption cap mirrors Meta's interactive body cap; audio is
      // excluded — it has no caption at all (flagged in validateNode).
      if (
        cfg.media_type !== "audio" &&
        cfg.caption &&
        cfg.caption.length > INTERACTIVE_LIMITS.bodyMaxLength
      ) {
        err(
          "caption",
          t("captionTooLong", { max: INTERACTIVE_LIMITS.bodyMaxLength }),
        );
      }
      break;
    }

    default:
      break;
  }

  return issues;
}

// ============================================================
// Per-node
// ============================================================

function validateNode(
  node: NodeInput,
  knownKeys: Set<string>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  // Meta hard limits first — shared with the every-save gate
  // (validateInteractiveLimits) so activation-time and save-time
  // can never disagree.
  issues.push(...interactiveLimitIssues(node));

  switch (node.node_type) {
    case "start": {
      const cfg = node.config as { next_node_key?: string };
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("startNeedsNext"),
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("startMissingNext", { key: cfg.next_node_key }),
        });
      }
      break;
    }

    case "send_message": {
      const cfg = node.config as { text?: string; next_node_key?: string };
      if (!cfg.text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "text",
          message: t("sendMessageNeedsText"),
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("sendMessageNeedsNext"),
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("sendMessageMissingNext", { key: cfg.next_node_key }),
        });
      }
      break;
    }

    case "send_media": {
      const cfg = node.config as {
        media_type?: "image" | "video" | "document" | "audio";
        media_url?: string;
        caption?: string;
        next_node_key?: string;
      };
      if (
        !cfg.media_type ||
        !["image", "video", "document", "audio"].includes(cfg.media_type)
      ) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "media_type",
          message: t("sendMediaNeedsType"),
        });
      }
      if (!cfg.media_url?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "media_url",
          message: t("sendMediaNeedsFile"),
        });
      }
      // Audio carries no caption on WhatsApp — Meta rejects the field
      // (400) and the sender strips it, so a caption here would be
      // silently dropped. Flag it instead of letting the author think
      // the customer will see it. The builder hides the caption field
      // for audio nodes; this catches configs written by other means.
      if (cfg.media_type === "audio" && cfg.caption?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "caption",
          message: t("audioNoCaption"),
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("sendMediaNeedsNext"),
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("sendMediaMissingNext", { key: cfg.next_node_key }),
        });
      }
      break;
    }

    case "send_buttons": {
      const cfg = node.config as {
        text?: string;
        buttons?: Array<{
          reply_id?: string;
          title?: string;
          next_node_key?: string;
        }>;
      };
      if (!cfg.text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "text",
          message: t("sendButtonsNeedsText"),
        });
      }
      const btns = cfg.buttons ?? [];
      if (btns.length < 1) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "buttons",
          message: t("sendButtonsNeedsButton"),
        });
      }
      const seenIds = new Set<string>();
      btns.forEach((b, i) => {
        const field = `buttons.${i}`;
        if (!b.reply_id?.trim()) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.reply_id`,
            message: t("buttonNeedsReplyId", { n: i + 1 }),
          });
        } else if (seenIds.has(b.reply_id)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.reply_id`,
            message: t("duplicateButtonReplyId", { id: b.reply_id }),
          });
        }
        if (b.reply_id) seenIds.add(b.reply_id);

        if (!b.title?.trim()) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.title`,
            message: t("buttonNeedsTitle", { n: i + 1 }),
          });
        }

        if (!b.next_node_key) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.next_node_key`,
            message: t("buttonNeedsNext", { n: i + 1 }),
          });
        } else if (!knownKeys.has(b.next_node_key)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: `${field}.next_node_key`,
            message: t("buttonMissingNext", { n: i + 1, key: b.next_node_key }),
          });
        }
      });
      break;
    }

    case "send_list": {
      const cfg = node.config as {
        text?: string;
        button_label?: string;
        sections?: Array<{
          title?: string;
          rows?: Array<{
            reply_id?: string;
            title?: string;
            description?: string;
            next_node_key?: string;
          }>;
        }>;
      };
      if (!cfg.text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "text",
          message: t("sendListNeedsText"),
        });
      }
      if (!cfg.button_label?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "button_label",
          message: t("sendListNeedsLabel"),
        });
      }
      const sections = cfg.sections ?? [];
      const totalRows = sections.reduce(
        (sum, s) => sum + (s.rows?.length ?? 0),
        0,
      );
      if (totalRows < 1) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "sections",
          message: t("sendListNeedsRow"),
        });
      }
      const seenIds = new Set<string>();
      sections.forEach((section, si) => {
        const rows = section.rows ?? [];
        rows.forEach((row, ri) => {
          const field = `sections.${si}.rows.${ri}`;
          if (!row.reply_id?.trim()) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.reply_id`,
              message: t("rowNeedsReplyId", { row: ri + 1, section: si + 1 }),
            });
          } else if (seenIds.has(row.reply_id)) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.reply_id`,
              message: t("duplicateRowId", { id: row.reply_id }),
            });
          }
          if (row.reply_id) seenIds.add(row.reply_id);

          if (!row.title?.trim()) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.title`,
              message: t("rowNeedsTitle", { n: ri + 1 }),
            });
          }
          if (!row.next_node_key) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.next_node_key`,
              message: t("rowNeedsNext", { n: ri + 1 }),
            });
          } else if (!knownKeys.has(row.next_node_key)) {
            issues.push({
              severity: "error",
              scope: "node",
              node_key: node.node_key,
              field: `${field}.next_node_key`,
              message: t("rowMissingNext", { n: ri + 1, key: row.next_node_key }),
            });
          }
        });
      });
      break;
    }

    case "collect_input": {
      const cfg = node.config as {
        prompt_text?: string;
        var_key?: string;
        next_node_key?: string;
      };
      if (!cfg.prompt_text?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "prompt_text",
          message: t("collectNeedsPrompt"),
        });
      }
      if (!cfg.var_key?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "var_key",
          message: t("collectNeedsVarKey"),
        });
      } else if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cfg.var_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "var_key",
          message: t("invalidVarKey", { key: cfg.var_key }),
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("collectNeedsNext"),
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("collectMissingNext", { key: cfg.next_node_key }),
        });
      }
      break;
    }

    case "condition": {
      const cfg = node.config as {
        subject?: "var" | "tag" | "contact_field";
        subject_key?: string;
        operator?: "equals" | "contains" | "present" | "absent";
        value?: string;
        true_next?: string;
        false_next?: string;
      };
      if (!cfg.subject || !["var", "tag", "contact_field"].includes(cfg.subject)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "subject",
          message: t("conditionNeedsSubject"),
        });
      }
      if (!cfg.subject_key?.trim()) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "subject_key",
          message: t("conditionNeedsSubjectKey"),
        });
      }
      if (
        !cfg.operator ||
        !["equals", "contains", "present", "absent"].includes(cfg.operator)
      ) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "operator",
          message: t("conditionNeedsOperator"),
        });
      } else if (
        (cfg.operator === "equals" || cfg.operator === "contains") &&
        (cfg.value === undefined || cfg.value === "")
      ) {
        issues.push({
          severity: "warning",
          scope: "node",
          node_key: node.node_key,
          field: "value",
          message: t("operatorNeedsValue", { operator: cfg.operator }),
        });
      }
      for (const branch of ["true_next", "false_next"] as const) {
        const key = cfg[branch];
        if (!key) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: branch,
            message: t("conditionNeedsBranch", {
              branch: branch === "true_next" ? "true" : "false",
            }),
          });
        } else if (!knownKeys.has(key)) {
          issues.push({
            severity: "error",
            scope: "node",
            node_key: node.node_key,
            field: branch,
            message: t("conditionMissingBranch", { branch, key }),
          });
        }
      }
      break;
    }

    case "set_tag": {
      const cfg = node.config as {
        mode?: "add" | "remove";
        tag_id?: string;
        next_node_key?: string;
      };
      if (!cfg.mode || !["add", "remove"].includes(cfg.mode)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "mode",
          message: t("setTagNeedsMode"),
        });
      }
      if (!cfg.tag_id) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "tag_id",
          message: t("setTagNeedsTag"),
        });
      }
      if (!cfg.next_node_key) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("setTagNeedsNext"),
        });
      } else if (!knownKeys.has(cfg.next_node_key)) {
        issues.push({
          severity: "error",
          scope: "node",
          node_key: node.node_key,
          field: "next_node_key",
          message: t("setTagMissingNext", { key: cfg.next_node_key }),
        });
      }
      break;
    }

    case "handoff":
    case "end":
      // Terminal nodes have no outgoing edges; nothing to validate
      // beyond their existence.
      break;

    default:
      issues.push({
        severity: "error",
        scope: "node",
        node_key: node.node_key,
        message: t("unknownNodeType", { type: node.node_type }),
      });
  }

  return issues;
}

// ============================================================
// Reachability — BFS from the entry, follow outgoing edges per node
// ============================================================

export function reachableFromEntry(
  entryKey: string,
  nodes: NodeInput[],
): Set<string> {
  const byKey = new Map<string, NodeInput>();
  for (const n of nodes) byKey.set(n.node_key, n);

  const visited = new Set<string>();
  const queue: string[] = [entryKey];
  while (queue.length > 0) {
    const key = queue.shift() as string;
    if (visited.has(key)) continue;
    visited.add(key);
    const node = byKey.get(key);
    if (!node) continue;
    for (const next of outgoingEdges(node)) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return visited;
}

function outgoingEdges(node: NodeInput): string[] {
  switch (node.node_type) {
    case "start":
    case "send_message":
    case "send_media":
    case "collect_input":
    case "set_tag": {
      const cfg = node.config as { next_node_key?: string };
      return cfg.next_node_key ? [cfg.next_node_key] : [];
    }
    case "condition": {
      const cfg = node.config as {
        true_next?: string;
        false_next?: string;
      };
      const out: string[] = [];
      if (cfg.true_next) out.push(cfg.true_next);
      if (cfg.false_next) out.push(cfg.false_next);
      return out;
    }
    case "send_buttons": {
      const cfg = node.config as {
        buttons?: Array<{ next_node_key?: string }>;
      };
      return (cfg.buttons ?? [])
        .map((b) => b.next_node_key)
        .filter((k): k is string => !!k);
    }
    case "send_list": {
      const cfg = node.config as {
        sections?: Array<{ rows?: Array<{ next_node_key?: string }> }>;
      };
      const out: string[] = [];
      for (const s of cfg.sections ?? []) {
        for (const r of s.rows ?? []) {
          if (r.next_node_key) out.push(r.next_node_key);
        }
      }
      return out;
    }
    case "handoff":
    case "end":
    default:
      return [];
  }
}
