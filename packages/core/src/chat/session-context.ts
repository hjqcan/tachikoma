import {
  calculateContextTokens,
  estimateTokens,
  type AgentSession,
} from '@earendil-works/pi-coding-agent';
import type { ChatContextDefaults, ChatModelRef } from './types.ts';

const ENTRY = 'tachikoma.context-window';

/** One session's working budget. The Pi model keeps its physical request/output limits. */
export class SessionContext {
  private budget: number | null = null;
  private appliedBudget: number | null = null;
  private readonly nativeSettings;

  constructor(
    private readonly session: AgentSession,
    private readonly defaults?: ChatContextDefaults
  ) {
    this.nativeSettings = session.settingsManager.getCompactionSettings();
    const entry = session.sessionManager
      .getBranch()
      .findLast((item) => item.type === 'custom' && item.customType === ENTRY);
    if (
      entry?.type === 'custom' &&
      typeof entry.data === 'number' &&
      Number.isSafeInteger(entry.data) &&
      entry.data > 0
    )
      this.budget = entry.data;
    this.apply();
  }

  private bounds() {
    const model = this.session.model;
    if (!model) return null;
    const reported = (this.session.routedModel?.model ?? model).contextWindow;
    const physical = Number.isSafeInteger(reported) && reported > 0 ? reported : 0;
    const policy =
      this.defaults?.models[JSON.stringify([model.provider, model.id])] ?? this.defaults?.fallback;
    const maxWindow = Math.min(physical, policy?.windowTokens ?? physical);
    const defaultWindow = Math.min(
      maxWindow,
      policy?.windowTokens ?? policy?.catalogWindow ?? physical
    );
    return { model, physical, maxWindow, defaultWindow, policy };
  }

  private requireBounds() {
    const bounds = this.bounds();
    if (bounds) return bounds;
    throw new Error(
      this.session.model ? 'Unknown model context window.' : 'Session has no context model.'
    );
  }

  apply() {
    if (!this.defaults && this.budget === null && this.appliedBudget === null) return;
    const bounds = this.bounds();
    // A session can open before a provider supplies its model's capacity.
    if (!bounds) return;
    const { physical, maxWindow, defaultWindow, policy } = bounds;
    if (!physical) {
      if (policy)
        this.session.settingsManager.applyOverrides({
          compaction: { enabled: policy.autoCompact },
        });
      return;
    }
    const window = Math.min(this.budget ?? defaultWindow, maxWindow);
    const fraction = policy
      ? policy.thresholdPercent / 100
      : Math.max(0, 1 - this.nativeSettings.reserveTokens / physical);
    // Cindy buildPiSettingsJsonContent expresses the working budget through Pi's native reserve.
    const reserveTokens =
      !policy && this.budget === null
        ? this.nativeSettings.reserveTokens
        : Math.max(1, Math.ceil(physical - window * fraction));
    const keepRecentTokens = Math.min(
      this.nativeSettings.keepRecentTokens,
      Math.max(1, Math.floor((physical - reserveTokens) / 2))
    );
    this.session.settingsManager.applyOverrides({
      compaction: {
        enabled: policy?.autoCompact ?? this.nativeSettings.enabled,
        reserveTokens,
        keepRecentTokens:
          !policy && this.budget === null ? this.nativeSettings.keepRecentTokens : keepRecentTokens,
      },
    });
    this.appliedBudget = this.budget;
  }

  setBudget(tokens: number | null, expected: ChatModelRef, busy: boolean) {
    const { model, maxWindow } = this.requireBounds();
    if (expected.provider !== model.provider || expected.model !== model.id)
      throw new Error('会话模型已更改，请重新选择窗口。');
    if (
      tokens !== null &&
      (!Number.isSafeInteger(tokens) ||
        tokens < Math.min(1_000, maxWindow) ||
        tokens > Math.min(maxWindow, 100_000_000))
    )
      throw new Error(`窗口须介于 ${Math.min(1_000, maxWindow)} 与 ${maxWindow} tokens 之间。`);
    if (tokens !== this.budget) {
      this.session.sessionManager.appendCustomEntry(ENTRY, tokens);
      this.budget = tokens;
    }
    if (!busy) this.apply();
    return this.snapshot();
  }

  snapshot() {
    const { model, physical, defaultWindow, maxWindow } = this.requireBounds();
    const windowTokens = Math.min(this.appliedBudget ?? defaultWindow, maxWindow);
    const settings = this.session.settingsManager.getCompactionSettings(model);
    const { messages } = this.session.sessionManager.buildSessionProjection();
    const live = this.session.getContextUsage()?.tokens;
    // Pi deliberately withholds pre-compaction usage. Estimate the surviving summary and
    // recent messages using Pi's own tokenizer heuristic, including on transcript reopen.
    const usedTokens =
      live != null && live > 0
        ? live
        : messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    const last = messages.at(-1);
    const measured =
      last?.role === 'assistant' &&
      last.stopReason !== 'error' &&
      last.stopReason !== 'aborted' &&
      live != null &&
      live > 0 &&
      calculateContextTokens(last.usage) === live;
    return {
      model: { provider: model.provider as string, model: model.id },
      usedTokens: Math.max(0, Math.round(usedTokens)),
      estimated: !measured,
      hasHistory: messages.some(
        (message) => message.role === 'user' || message.role === 'assistant'
      ),
      windowTokens,
      maxWindow,
      defaultWindow,
      budget: this.budget,
      pending: this.budget !== this.appliedBudget,
      autoCompact: settings.enabled,
      thresholdTokens: Math.max(0, physical - settings.reserveTokens),
    };
  }
}
