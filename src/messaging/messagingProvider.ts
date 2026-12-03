/**
 * Messaging provider seam (issue #43 / Batch 5 §B/§C).
 *
 * TRUTHFUL-BY-CONSTRUCTION: this integration has NO official LinkedIn
 * messaging capability (see docs/batch5-api-feasibility.md — no Messages
 * API permission is requestable in the current public API program, and
 * ordinary member inbox access is not offered to custom projects). We
 * therefore ship a clean provider SEAM, not fake tools:
 *
 *  - The interface models what an AUTHORIZED future integration would
 *    need (send/reply semantics behind an explicit-confirmation gate).
 *  - No implementation exists that can actually send anything; the
 *    registry returns "not-configured" with the precise reason.
 *  - The messaging status tool reports the true state and NEVER
 *    pretends messages were sent, drafts are delivered, or an inbox
 *    exists.
 *
 * Draft/preparation functionality is user-owned and local (draft
 * records with provenance) — "compose + review + handoff", never
 * submission.
 */
import { z } from 'zod';

/** What a future authorized messaging integration must provide. Clean
 * seam: implementable without touching tool code; nothing implements it
 * today (LinkedIn does not offer it to this integration). */
export interface MessagingChannelProvider {
  readonly id: string;
  /** Human-readable channel name. */
  readonly displayName: string;
  /** Truthful availability of THIS channel in this deployment. */
  status(): MessagingChannelStatus;
  /** Send a message — ONLY callable when status.available === true and
   * after explicit user confirmation. No implementation exists today. */
  send(input: MessagingSendInput): Promise<MessagingSendResult>;
}

export interface MessagingChannelStatus {
  readonly available: boolean;
  readonly reason: string;
  /** What the channel could do IF authorized (capability disclosure). */
  readonly wouldProvide: readonly string[];
}

export interface MessagingSendInput {
  readonly recipientId: string;
  readonly body: string;
}

export interface MessagingSendResult {
  readonly sent: boolean;
  readonly messageId?: string | undefined;
  readonly error?: string | undefined;
}

/** The truthful "no channel" status every deployment reports today. */
export const NO_MESSAGING_CHANNEL: MessagingChannelStatus = {
  available: false,
  reason:
    'LinkedIn offers no member messaging API to this integration: the Messages/Invitation APIs are not a requestable product in the current public API program, and ordinary member inbox access is not offered to custom projects (see docs/batch5-api-feasibility.md). This integration therefore has NO sending capability and will not fabricate one.',
  wouldProvide: [
    'if LinkedIn later offers an authorized messaging product: send-to-connection with explicit per-message user confirmation, delivery receipts, and full audit',
  ],
} as const;

/** The registry: always at least one entry so the status tool can report
 * truthfully; more channels can be registered when real, legitimately
 * supported external channels exist (none ship in this batch). */
export class MessagingChannelRegistry {
  private readonly channels = new Map<string, MessagingChannelProvider>();

  register(p: MessagingChannelProvider): void {
    this.channels.set(p.id, p);
  }

  list(): readonly MessagingChannelProvider[] {
    return [...this.channels.values()];
  }

  capabilityReport(): {
    messagingAvailable: boolean;
    channels: { id: string; displayName: string; available: boolean; reason: string }[];
  } {
    const entries = this.list().map((c) => {
      const st = c.status();
      return { id: c.id, displayName: c.displayName, available: st.available, reason: st.reason };
    });
    return { messagingAvailable: entries.some((e) => e.available), channels: entries };
  }
}

/** The only registered "channel": a truthful non-capability placeholder
 * that can never send. It exists so the seam is exercised end-to-end
 * (registration, status, refusal) and so a future real channel slots
 * into the SAME registry with zero tool-layer changes. */
export class LinkedInMessagingUnavailableProvider implements MessagingChannelProvider {
  readonly id = 'linkedin-member-messaging';
  readonly displayName = 'LinkedIn member messaging (not available)';

  status(): MessagingChannelStatus {
    return NO_MESSAGING_CHANNEL;
  }

  send(): Promise<MessagingSendResult> {
    // Unreachable by design: the tool layer refuses to call send() when
    // status().available is false. Defense-in-depth: refuse anyway —
    // a provider that cannot send must NEVER pretend to.
    return Promise.resolve({ sent: false, error: 'messaging is not available in this integration' });
  }
}

export function buildMessagingRegistry(): MessagingChannelRegistry {
  const reg = new MessagingChannelRegistry();
  reg.register(new LinkedInMessagingUnavailableProvider());
  return reg;
}

// ---- messaging draft payloads (local, user-owned) ---- //

export const MessagingDraftSchema = z.object({
  recipientHint: z.string().min(1).max(200),
  body: z.string().min(1).max(3000),
}).strict();
export type MessagingDraftInput = z.infer<typeof MessagingDraftSchema>;
