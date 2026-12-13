import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { api, type LlmProfileView, type LlmProviderKind, type LlmProfilesView, type LlmSettings, type LlmSettingsPatch, type ThinkingEffort } from "../api/client";
import { showToast, toastFailure } from "../ui/toast";
import { PopMenu } from "../ui/PopMenu";
import { DangerDialog } from "../ui/DangerDialog";
import { Icon } from "../ui/icons";
import { useModalLayer } from "../ui/modalLayer";

/** LLM 连接配置弹窗：服务商、接口地址、密钥与计价；字段失焦即 PUT。
  模型、思考档位与超时属于通用设置，在用户菜单的「模型设置」里改。 */
export function LlmSettingsControl({ variant = "pill", open: controlledOpen, onOpenChange }: {
  variant?: "pill" | "button" | "none";
  /** 受控打开：给了就当纯弹窗用，不渲染触发按钮。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}): ReactElement {
  const [llm, setLlm] = useState<LlmSettings | null>(null);
  const [innerOpen, setInnerOpen] = useState(false);
  const open = controlledOpen ?? innerOpen;
  const setOpen = (next: boolean | ((current: boolean) => boolean)): void => {
    const value = typeof next === "function" ? next(open) : next;
    if (onOpenChange) onOpenChange(value);
    else setInnerOpen(value);
  };
  /** 被引擎拒绝（422）的原因，就地显示在表单里。 */
  const [rejected, setRejected] = useState<string | null>(null);
  /** 区分「尚未读取完成」与「无法读取」。 */
  const [loadFailed, setLoadFailed] = useState(false);
  /** 用户配置过的连接（LLM profile）：切换时先让引擎做一次连通性检查。 */
  const [profiles, setProfiles] = useState<LlmProfilesView | null>(null);
  const [activating, setActivating] = useState(false);
  const [pickerAnchor, setPickerAnchor] = useState<HTMLElement | null>(null);
  const [testNote, setTestNote] = useState("");
  const [testing, setTesting] = useState(false);
  const [naming, setNaming] = useState<null | "rename" | "create">(null);
  const [confirmDrop, setConfirmDrop] = useState(false);
  const [draftName, setDraftName] = useState("");

  useEffect(() => {
    let current = true;
    api.getLlmSettings()
      .then((next) => { if (current) setLlm(next); })
      .catch(() => { if (current) setLoadFailed(true); });
    return () => { current = false; };
  }, []);

  useModalLayer(() => { setOpen(false); setPickerAnchor(null); }, open);
  useEffect(() => {
    if (!open && !pickerAnchor) return;
    void api.getLlmProfiles().then(setProfiles).catch(() => undefined);
  }, [open, pickerAnchor]);

  const test = async (): Promise<void> => {
    setTesting(true);
    setTestNote("");
    setRejected(null);
    if (!profiles?.activeId) return;
    try {
      await api.testLlmProfile({ id: profiles.activeId });
      setTestNote("连接成功");
    } catch (error) {
      setRejected(error instanceof Error ? error.message : "连接失败");
    } finally {
      setTesting(false);
    }
  };

  /** 切换失败的那套：留着 id 与原因，让用户能强制切过去修它。 */
  const [blockedSwitch, setBlockedSwitch] = useState<{ id: string; name: string; reason: string } | null>(null);
  const activate = async (id: string, force = false): Promise<void> => {
    setActivating(true);
    setRejected(null);
    setBlockedSwitch(null);
    try {
      const next = await api.activateLlmProfile(id, force);
      setProfiles(next);
      setLlm(await api.getLlmSettings());
      showToast(next.notice ?? `已切换到「${next.profiles.find((item) => item.id === id)?.name ?? id}」`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "切换失败";
      setRejected(reason);
      toastFailure("切换失败", error);
      // 连不通也要能切过去改它，否则这条配置既改不了也删不掉
      if (/连接失败/.test(reason)) {
        setBlockedSwitch({ id, name: profiles?.profiles.find((item) => item.id === id)?.name ?? id, reason });
      }
    } finally {
      setActivating(false);
    }
  };

  /** 改名只传 id + name；另存为则抓当前连接存一条新的。 */
  const commitNaming = async (): Promise<void> => {
    const name = draftName.trim();
    const activeId = profiles?.activeId;
    if (!name) return;
    try {
      if (naming === "rename") {
        if (!activeId) return;
        setProfiles(await api.saveLlmProfile({ id: activeId, name }));
        showToast("已重命名");
      } else {
        setProfiles(await api.captureLlmProfile(name));
        showToast("已保存为新配置");
      }
      setNaming(null);
    } catch (error) {
      toastFailure(naming === "rename" ? "重命名失败" : "保存配置失败", error);
    }
  };

  const dropProfile = async (): Promise<void> => {
    const activeId = profiles?.activeId;
    if (!activeId) return;
    try {
      const next = await api.deleteLlmProfile(activeId);
      setProfiles(next);
      // 删的是当前配置：运行时已被引擎清空，这里同步刷新界面
      setLlm(await api.getLlmSettings());
      if (!next.activeId) showToast("已删除，请重新选一套配置启用");
    } catch (error) {
      toastFailure("删除配置失败", error);
    }
  };

  /** 容量属于这套配置（按模型不同），直接写 profile；不写运行时设置。 */
  const activeProfile = profiles?.profiles.find((item) => item.id === profiles.activeId);
  const updateCapacity = (patch: { contextWindow?: string; maxOutputTokens?: string }): void => {
    if (!profiles?.activeId) return;
    const previous = profiles;
    setProfiles({ ...profiles, profiles: profiles.profiles.map((item) => (item.id === profiles.activeId ? { ...item, ...patch } : item)) });
    api.saveLlmProfile({ id: profiles.activeId, ...patch })
      .then((next) => setProfiles(next))
      .catch((error: unknown) => {
        setProfiles(previous);
        toastFailure("保存容量失败", error);
      });
  };

  const updateLlm = (partial: LlmSettingsPatch): void => {
    if (!llm) return;
    const previous = llm;
    // 密钥不做乐观更新：本地只存掩码，明文以引擎响应为准
    const { apiKey: _ignored, ...rest } = partial;
    setLlm({ ...llm, ...rest });
    api.updateLlmSettings(partial)
      .then((next) => {
        setLlm(next);
        setRejected(null);
        // 同时落进当前这套配置：只写运行时会让人以为改的是配置，一切换就没了，
        // 反过来某次「另存为配置」还会把混合态存成新配置。
        const toProfile = {
          ...(partial.provider ? { provider: partial.provider } : {}),
          ...(partial.model !== undefined ? { model: partial.model } : {}),
          ...(partial.baseUrl !== undefined ? { baseUrl: partial.baseUrl } : {}),
          ...(partial.apiKey !== undefined ? { apiKey: partial.apiKey } : {}),
          ...(partial.inputUsdPerMillion !== undefined ? { inputUsdPerMillion: partial.inputUsdPerMillion } : {}),
          ...(partial.outputUsdPerMillion !== undefined ? { outputUsdPerMillion: partial.outputUsdPerMillion } : {}),
          ...(partial.cacheHitUsdPerMillion !== undefined ? { cacheHitUsdPerMillion: partial.cacheHitUsdPerMillion } : {})
        };
        if (profiles?.activeId && Object.keys(toProfile).length) {
          api.saveLlmProfile({ id: profiles.activeId, ...toProfile }).then(setProfiles).catch(() => undefined);
        }
      })
      .catch((error: unknown) => {
        setLlm(previous);
        const reason = error instanceof Error ? error.message : "";
        // 拒因存进表单，弹窗只报状态
        setRejected(reason || "保存失败");
        toastFailure("保存失败", error);
      });
  };

  const status = activeSummary(llm, loadFailed);

  return (
    <>
      {variant === "none" ? null : variant === "pill" ? (
        <button
          type="button"
          className={`rail-model-pill${status.local ? " warn" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={`${status.text} · 点击配置模型与连接`}
          onClick={(event) => setPickerAnchor(pickerAnchor ? null : event.currentTarget)}
        >
          <Icon name={status.local ? "alert" : "zap"} size={12} />
          <span className="pill-name">{status.pill}</span>
          <span>思考 {status.thinking}</span>
        </button>
      ) : (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-haspopup="dialog"
          aria-expanded={open}
          title={`${status.text} · 点击配置模型与连接`}
          onClick={() => setOpen((value) => !value)}
        >
          <Icon name={status.local ? "alert" : "settings"} size={14} />模型与计价
        </button>
      )}
      {confirmDrop ? (
        <DangerDialog
          title="删除这套配置？"
          body="保存的密钥会一起删掉；运行时会一并清空，需要重新选一套启用。"
          deleteLabel="删除"
          onDelete={() => { setConfirmDrop(false); void dropProfile(); }}
          onClose={() => setConfirmDrop(false)}
        />
      ) : null}
      <PopMenu
        anchor={pickerAnchor}
        ariaLabel="切换 LLM 配置"
        onClose={() => setPickerAnchor(null)}
        items={[
          ...(profiles?.profiles.length
            ? profiles.profiles.map((item) => ({
                key: item.id,
                label: <ProfileOption item={item} active={item.id === profiles.activeId} />,
                onSelect: () => { void activate(item.id); }
              }))
            : [{ key: "empty", label: profiles ? "（还没有配置）" : "正在读取配置…", disabled: true, onSelect: () => undefined }]),
          { key: "manage", label: "管理配置…", onSelect: () => setOpen(true) }
        ]}
      />
      {open && (
        <div className="modal-mask" onClick={() => setOpen(false)}>
          <div className="modal wide llm-settings" role="dialog" aria-label="模型与推理设置" onClick={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <h3>LLM 配置</h3>
              <span className="fs-11 faint" title={status.title}>{status.text}</span>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={() => setOpen(false)}><Icon name="x" size={14} /></button>
            </div>
            <div className="modal-body">
              <div className="profile-bar">
                {naming ? (
                  <>
                    <input
                      className="text-input"
                      value={draftName}
                      placeholder="配置名称"
                      aria-label="配置名称"
                      spellCheck={false}
                      autoFocus
                      onChange={(event) => setDraftName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void commitNaming(); }
                        if (event.key === "Escape") { event.nativeEvent.stopPropagation(); setNaming(null); }
                      }}
                    />
                    <button type="button" className="btn btn-ghost btn-sm" disabled={!draftName.trim()} onClick={() => void commitNaming()}>保存</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNaming(null)}>取消</button>
                  </>
                ) : (
                  <>
                    <select
                      className="select"
                      aria-label="切换 LLM 配置"
                      value={profiles?.activeId ?? ""}
                      disabled={!profiles || activating}
                      onChange={(event) => void activate(event.target.value)}
                    >
                      {profiles?.profiles.length
                        ? profiles.profiles.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.model || "未设模型"}</option>)
                        : <option value="">{profiles ? "（还没有配置）" : "正在读取配置…"}</option>}
                    </select>
                    <button
                      type="button"
                      className="icon-btn"
                      title="重命名当前配置"
                      aria-label="重命名当前配置"
                      disabled={!profiles?.activeId || activating}
                      onClick={() => {
                        setDraftName(profiles?.profiles.find((item) => item.id === profiles.activeId)?.name ?? "");
                        setNaming("rename");
                      }}
                    ><Icon name="edit" size={14} /></button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="把当前连接另存为配置"
                      aria-label="另存为配置"
                      onClick={() => { setDraftName(`配置 ${String((profiles?.profiles.length ?? 0) + 1)}`); setNaming("create"); }}
                    ><Icon name="plus" size={14} /></button>
                    <button type="button" className="icon-btn" title="删除当前配置" aria-label="删除当前配置" disabled={!profiles?.activeId || profiles.profiles.length <= 1} onClick={() => setConfirmDrop(true)}><Icon name="trash" size={14} /></button>
                  </>
                )}
              </div>
              {activating ? <p className="field-note">正在检测连接…</p> : null}
              {rejected ? <p className="error-message" role="alert">{rejected}</p> : null}
              {blockedSwitch ? (
                <div className="blocked-switch">
                  <p className="field-note">「{blockedSwitch.name}」连不通，但可以先切过去再改地址或模型。</p>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={activating} onClick={() => void activate(blockedSwitch.id, true)}>
                    仍然切换
                  </button>
                </div>
              ) : null}
              <div className="field-grid two">
                <TextSetting
                  label="模型名称"
                  value={llm?.model ?? ""}
                  placeholder="必填，例如 deepseek-v4-pro"
                  disabled={!llm}
                  onCommit={(model) => updateLlm({ model })}
                />
                <SelectSetting
                  label="思考档位（主力任务）"
                value={llm?.thinking ?? "auto"}
                disabled={!llm}
                hint=""
                ariaLabel="思考模式与强度"
                onChange={(thinking) => updateLlm({ thinking: thinking as ThinkingEffort })}
                options={[
                    { value: "auto", label: "自动（模型默认）" },
                    ...(["off", "low", "high", "max"] as const).map((effort) => ({ value: effort, label: THINKING_EFFORT_LABEL[effort] }))
                  ]}
                />
              </div>
              <TextSetting
                label="接口地址"
                value={llm?.baseUrl ?? ""}
                placeholder={llm?.defaults.baseUrl ?? ""}
                disabled={!llm}
                onCommit={(baseUrl) => updateLlm({ baseUrl })}
                trailing={(
                  <select
                    className="select protocol-select"
                    aria-label="兼容协议"
                    value={llm?.provider === "anthropic" ? "anthropic" : "openai-compatible"}
                    disabled={!llm}
                    onChange={(event) => updateLlm({ provider: event.target.value as LlmProviderKind | "" })}
                  >
                    <option value="openai-compatible">OpenAI 协议兼容</option>
                    <option value="anthropic" disabled>Anthropic 协议兼容</option>
                  </select>
                )}
              />
              <SecretSetting
                saved={llm?.apiKeyMasked ?? ""}
                placeholder="未配置"
                disabled={!llm}
                onSave={(apiKey) => updateLlm({ apiKey })}
                onClear={() => updateLlm({ apiKey: "" })}
              />
              <details className="advanced">
                <summary>高级设置</summary>
                <div className="field-section">
                  <div className="field-grid two">
                    <TextSetting
                      label="请求超时"
                      numeric
                      inlineNote
                      value={llm?.timeoutMs ?? ""}
                      placeholder={String(llm?.defaults.timeoutMs ?? 12000)}
                      disabled={!llm}
                      note="毫秒"
                      onCommit={(timeoutMs) => updateLlm({ timeoutMs })}
                    />
                  </div>
                </div>
                <div className="field-section">
                  <div className="section-title">模型容量</div>
                  <div className="field-grid two">
                    <TextSetting
                      label="上下文窗口"
                      numeric
                      inlineNote
                      value={activeProfile?.contextWindow ?? ""}
                      placeholder={String(llm?.defaults.contextWindow ?? "")}
                      disabled={!activeProfile}
                      note="token"
                      onCommit={(contextWindow) => updateCapacity({ contextWindow })}
                    />
                    <TextSetting
                      label="LLM单次最大输出"
                      numeric
                      inlineNote
                      value={activeProfile?.maxOutputTokens ?? ""}
                      placeholder={String(llm?.defaults.maxOutputTokens ?? "")}
                      disabled={!activeProfile}
                      note="token"
                      onCommit={(maxOutputTokens) => updateCapacity({ maxOutputTokens })}
                    />
                  </div>
                </div>
                <div className="field-section">
                  <div className="section-title">单价</div>
                  <div className="field-grid three">
                    <TextSetting
                      label="输入"
                      numeric
                      inlineNote
                      note="元/百万token"
                      value={llm?.inputUsdPerMillion ?? ""}
                      placeholder={ratePlaceholder(llm, "input")}
                      disabled={!llm}
                      onCommit={(inputUsdPerMillion) => updateLlm({ inputUsdPerMillion })}
                    />
                    <TextSetting
                      label="输入命中"
                      numeric
                      inlineNote
                      note="元/百万token"
                      value={llm?.cacheHitUsdPerMillion ?? ""}
                      placeholder={ratePlaceholder(llm, "cacheHit")}
                      disabled={!llm}
                      onCommit={(cacheHitUsdPerMillion) => updateLlm({ cacheHitUsdPerMillion })}
                    />
                    <TextSetting
                      label="输出"
                      numeric
                      inlineNote
                      note="元/百万token"
                      value={llm?.outputUsdPerMillion ?? ""}
                      placeholder={ratePlaceholder(llm, "output")}
                      disabled={!llm}
                      onCommit={(outputUsdPerMillion) => updateLlm({ outputUsdPerMillion })}
                    />
                  </div>
                  {llm?.pricing ? <p className={`field-note${pricingLive(llm) ? "" : " warn"}`}>{pricingReadout(llm)}</p> : null}
                </div>
              </details>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn btn-ghost btn-sm" disabled={testing || !profiles?.activeId} onClick={() => void test()}>{testing ? "测试中…" : "测试连接"}</button>
              <span className="modal-note">{testNote}</span>
              <button type="button" className="btn btn-primary" onClick={() => setOpen(false)}>完成</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

const THINKING_EFFORT_LABEL: Record<"off" | "low" | "high" | "max", string> = {
  off: "关闭",
  low: "低",
  high: "高",
  max: "最大"
};

/** 单价占位：留空时展示 .env 的值。 */
/** 单价占位：直接显示当前生效的数值，两层都没配才留空。 */
function ratePlaceholder(llm: LlmSettings | null, key: "input" | "output" | "cacheHit"): string {
  const source = llm?.pricingSources?.[key];
  if (!source || source === "unset" || !llm?.pricing) return "";
  return money(key === "input" ? llm.pricing.inputPerMillionUsd : key === "output" ? llm.pricing.outputPerMillionUsd : llm.pricing.cacheHitPerMillionUsd);
}

/** 三档里是否至少一档在计价；口径与引擎 pricingIsConfigured 一致。 */
function pricingLive(llm: LlmSettings): boolean {
  const p = llm.pricing;
  if (!p) return false;
  return p.inputPerMillionUsd > 0 || (p.cacheHitPerMillionUsd ?? 0) > 0 || p.outputPerMillionUsd > 0;
}

/** 计价读数一行：三个数与各档来源。 */
function pricingReadout(llm: LlmSettings): string {
  const p = llm.pricing;
  if (!p) return "单价读数未返回";
  if (!pricingLive(llm)) return "三种单价都没填，金额恒为 ¥0.0000，额度上限不会触发";
  const source = (key: "input" | "output" | "cacheHit"): string => ({ runtime: "界面", env: ".env", unset: "未配" })[llm.pricingSources?.[key] ?? "unset"];
  return `按 输入 ${money(p.inputPerMillionUsd)}（${source("input")}）· 输入命中 ${money(p.cacheHitPerMillionUsd)}（${source("cacheHit")}）· 输出 ${money(p.outputPerMillionUsd)}（${source("output")}）计价`;
}

/** 金额格式化；undefined 显示「按输入价」。 */
function money(value: number | undefined): string {
  return value === undefined ? "按输入价" : `¥${value.toFixed(3)}`;
}

/** 胶囊与弹窗共用的生效状态；pill 为短名，title 带协议全名。 */
function activeSummary(llm: LlmSettings | null, loadFailed: boolean): { pill: string; text: string; title: string; hint: string; thinking: string; local: boolean } {
  const thinking = llm?.thinking === "auto" || !llm?.thinking ? "自动" : THINKING_EFFORT_LABEL[llm.thinking];
  if (!llm) {
    return loadFailed
      ? { pill: "读不到", text: "读不到模型设置（引擎没连上）", title: "", hint: "", thinking, local: true }
      : { pill: "读取中…", text: "读取中…", title: "", hint: "", thinking, local: false };
  }
  if (llm.activeMode === "local") {
    return { pill: "未配模型", text: "未配模型（不发请求）", title: llm.activeProvider ?? "", hint: "服务商或密钥没配齐：对话与 LLM 出题会被当场挡下，摘要与规则题走确定性档。", thinking, local: true };
  }
  const [protocol, ...model] = (llm.activeModel ?? "").split(":");
  const slug = model.join(":") || llm.activeModel || "Auto";
  return { pill: slug, text: `${protocol} · ${slug}`, title: `${llm.activeProvider ?? ""} · ${llm.activeModel ?? ""}`, hint: "", thinking, local: false };
}

/** 文本设置项：本地草稿，失焦或回车提交。 */
function TextSetting({ label, value, placeholder, list, hint, note, inlineNote, numeric, disabled, onCommit, trailing }: { label: string; value: string; placeholder: string; list?: string; hint?: string; note?: string; inlineNote?: boolean; numeric?: boolean; disabled: boolean; onCommit: (next: string) => void; trailing?: ReactNode }): ReactElement {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  const commit = (): void => { const next = draft.trim(); if (next !== value) onCommit(next); };
  return (
    <div className="field" title={hint}>
      <div className="lbl-row">
        <span className="lbl">{label}</span>
        {(note && inlineNote) ? <span className="lbl-note">{note}</span> : null}
      </div>
      <div className={trailing ? "inline-field" : undefined}>
        <input
          className="text-input"
          value={draft}
          placeholder={placeholder}
          list={list}
          disabled={disabled}
          aria-label={label}
          inputMode={numeric ? "decimal" : undefined}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); commit(); } }}
        />
        {trailing}
      </div>
      {note && !inlineNote ? <span className="field-note">{note}</span> : null}
    </div>
  );
}

function SelectSetting({ label, value, options, disabled, hint, note, ariaLabel, onChange }: { label: string; value: string; options: { value: string; label: string; disabled?: boolean }[]; disabled: boolean; hint: string; note?: string; ariaLabel: string; onChange: (next: string) => void }): ReactElement {
  return (
    <label className="field">
      <span className="lbl">{label}</span>
      <select className="select" value={value} disabled={disabled} aria-label={ariaLabel} title={hint} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => <option key={option.value || "∅"} value={option.value} disabled={option.disabled}>{option.label}</option>)}
      </select>
      {note ? <span className="field-note">{note}</span> : null}
    </label>
  );
}

/** API Key 只写项：引擎从不回显明文；留空提交 = 不改动，清除只走 ✕ 按钮。 */
function SecretSetting({ saved, placeholder, disabled, onSave, onClear }: { saved: string; placeholder: string; disabled: boolean; onSave: (key: string) => void; onClear: () => void }): ReactElement {
  const [draft, setDraft] = useState("");
  // 显式保存：失焦不写，避免「想点测试却先触发保存/关窗」
  const commit = (): void => { if (draft.trim()) { onSave(draft.trim()); setDraft(""); } };
  return (
    <div className="field">
      <label className="lbl" htmlFor="llm-api-key">API Key</label>
      <span className="field-inline">
        <input
          id="llm-api-key"
          className="text-input"
          type="password"
          value={draft}
          placeholder={saved ? `已保存 ${saved}` : placeholder}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-label="API Key"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); commit(); } }}
        />
        <button type="button" className="btn btn-ghost btn-sm" disabled={disabled || !draft.trim()} onClick={commit}>保存</button>
        {saved ? <button type="button" className="icon-btn" title="清除已存密钥" disabled={disabled} onClick={() => { setDraft(""); onClear(); }}><Icon name="trash" size={14} /></button> : null}
      </span>
    </div>
  );
}

function ProfileOption({ item, active }: { item: LlmProfileView; active: boolean }): ReactElement {
  const price = item.inputUsdPerMillion || item.outputUsdPerMillion
    ? `${item.inputUsdPerMillion || "-"} / ${item.outputUsdPerMillion || "-"} 每百万`
    : "单价未配";
  return (
    <span className="profile-row">
      <span className="profile-row-main">
        <span className="profile-row-name">{item.name}</span>
        <span className="profile-row-model">{item.model || "Auto"}</span>
      </span>
      <span className="profile-row-price">{price}</span>
      {active ? <span className="profile-row-check" aria-hidden>✓</span> : null}
    </span>
  );
}
