// Settings → General → Privacy, and the one quiet question that asks for them. Off until the user says yes.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { X } from "lucide-react";
import { api, type TelemetryStatus } from "../lib/api";
import { rememberStatsAskedHere } from "../lib/statsReminder";
import { toast } from "../store";
import { Group, Row } from "./SettingsParts";
import { Modal, Pill, Spinner, Switch } from "./ui";
import { useFormat, useT, type TranslateFn } from "../i18n";

export const PRIVACY_URL = "https://github.com/swk-tools/threebot/blob/main/PRIVACY.md";
export const TELEMETRY_TRUST_LINE = "Only Threebot version, OS, and token counts per model — never chats, prompts, or file names.";

function blockedText(t: TranslateFn, blockedBy: TelemetryStatus["blockedBy"]) {
  return blockedBy === "DO_NOT_TRACK" ? t("settings.usageStats.blockedDoNotTrack") : t("settings.usageStats.blockedEnv");
}

/** The exact JSON of the next ping, gathered on request. */
export function NextPing({ compact = false }: { compact?: boolean } = {}) {
  const t = useT();
  const [state, setState] = useState<{ kind: "loading" } | { kind: "ready"; json: string } | { kind: "error" }>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    api.telemetryPreview().then((value) => { if (live) setState({ kind: "ready", json: JSON.stringify(value, null, 2) }); }).catch(() => { if (live) setState({ kind: "error" }); });
    return () => { live = false; };
  }, []);
  if (state.kind === "loading") return <div role="status" className={clsx("grid place-items-center", compact ? "h-14" : "h-20")}><Spinner /></div>;
  if (state.kind === "error") return <p role="alert" className="text-[12px] text-danger">{t("settings.usageStats.previewError")}</p>;
  return (
    <pre
      aria-label={t("settings.usageStats.nextPingAria")}
      className={clsx(
        "scroll-thin w-full max-w-full overflow-auto rounded-xl border border-line bg-app font-mono",
        compact ? "max-h-44 p-2.5 text-[10.5px] leading-[1.45]" : "max-h-72 p-3 text-[11.5px] leading-[1.5]",
      )}
    >
      {state.json}
    </pre>
  );
}

export function UsageStatsPane({ title }: { title?: string }) {
  const t = useT();
  const format = useFormat();
  const [status, setStatus] = useState<TelemetryStatus | null>(null);
  const [error, setError] = useState(false);
  const [showing, setShowing] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.telemetry().then(setStatus, () => setError(true)); }, []);
  const act = async (change: () => Promise<TelemetryStatus>) => {
    setBusy(true);
    try { setStatus(await change()); setShowing(false); } catch (e) { toast(e instanceof Error ? e.message : t("settings.saveError")); } finally { setBusy(false); }
  };
  if (error) return <p role="alert" className="text-[13px] text-danger">{t("settings.usageStats.loadError")}</p>;
  if (!status) return <div role="status" className="grid h-32 place-items-center"><Spinner /></div>;
  const lastSent = status.lastSentAt ? format.formatDate(status.lastSentAt, { dateStyle: "medium", timeStyle: "short" }) : t("common.never");
  return <>
    <Group title={title}>
      <Row title={t("settings.usageStats.shareTitle")} desc={status.blockedBy ? blockedText(t, status.blockedBy) : t("settings.usageStats.summary")}>
        <Switch checked={status.enabled} onChange={(on) => { if (!busy && !status.blockedBy) void act(() => api.setTelemetry(on)); }} label={t("settings.usageStats.shareTitle")} />
      </Row>
      <Row title={t("settings.usageStats.lastSent")} desc={status.enabled && !status.endpoint ? t("settings.usageStats.noCollector") : status.lastError && status.enabled ? t("settings.usageStats.lastTryFailed") : undefined}><span className="text-[13px] text-muted">{lastSent}</span></Row>
      <Row title={t("settings.usageStats.installId")} desc={<span className="font-mono">{status.installId}</span>}>
        <Pill variant="soft" disabled={busy} onClick={() => void act(api.resetTelemetryId)}>{t("common.reset")}</Pill>
      </Row>
      <Row title={t("settings.usageStats.nextPing")}>{!showing && <Pill variant="soft" onClick={() => setShowing(true)}>{t("settings.usageStats.seeWhatsSent")}</Pill>}</Row>
      {showing && <div className="p-4"><NextPing /></div>}
    </Group>
    <p className="-mt-4 mb-6 pl-3.5 pt-2 text-[12.5px] text-muted">{t("settings.usageStats.intro")} <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{t("settings.usageStats.whatsCollected")}</a></p>
  </>;
}

/**
 * The one quiet stats question for installs that didn't answer it in the first-run wizard (updates from a
 * version without stats, or a wizard left early): a small card at the foot of the Bot list, never a modal
 * on launch. Share, No thanks and × all answer it for good; SidebarReminders decides when it shows.
 */
export function StatsReminder({ large = false, onDone }: { large?: boolean; onDone: () => void }) {
  const t = useT();
  const [details, setDetails] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [showing, setShowing] = useState(false);
  const answer = (share: boolean) => {
    rememberStatsAskedHere();
    onDone();
    void api.setTelemetry(share).catch(() => { /* This browser remembers the answer; Settings → General → Privacy can still change it. */ });
  };
  return <>
    <div
      className={clsx("stats-reminder mb-2 flex min-w-0 shrink-0 flex-col gap-1.5 rounded-xl border border-line bg-elevated/60 p-2.5", large ? "mx-4" : "mx-2")}
      role="note"
      aria-label={t("settings.usageStats.shareTitle")}
    >
      <div className="flex items-center gap-1">
        <p className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg">{t("settings.usageStats.reminderTitle")}</p>
        <button
          type="button"
          onClick={() => answer(false)}
          aria-label={t("settings.usageStats.noThanks")}
          title={t("settings.usageStats.noThanks")}
          className="grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      <p className="text-[11.5px] leading-4 text-muted">{t("settings.usageStats.trustLine")}</p>
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        <button
          type="button"
          data-stats-share
          onClick={() => answer(true)}
          className="inline-flex h-7 shrink-0 items-center rounded-full bg-pill-soft px-2.5 text-[12px] font-medium text-fg hover:bg-active"
        >
          {t("settings.usageStats.share")}
        </button>
        <button
          type="button"
          data-stats-preview-toggle
          aria-expanded={showPreview}
          onClick={() => setShowPreview((open) => !open)}
          className="inline-flex h-7 shrink-0 items-center rounded-full px-2 text-[12px] text-muted underline underline-offset-2 hover:bg-hover hover:text-fg"
        >
          {showPreview ? t("settings.usageStats.hidePayload") : t("settings.usageStats.previewPayload")}
        </button>
        <button
          type="button"
          onClick={() => setDetails(true)}
          className="inline-flex h-7 shrink-0 items-center rounded-full px-2 text-[12px] text-muted hover:bg-hover hover:text-fg"
        >
          {t("common.details")}
        </button>
      </div>
      {showPreview && <div className="min-w-0 pt-1"><NextPing compact /></div>}
    </div>
    {details && <Modal onClose={() => setDetails(false)} title={t("settings.usageStats.promptTitle")} className="w-[min(520px,94vw)]">
      <div className="px-5 pb-5">
        <p className="text-[13.5px] text-muted">{t("settings.usageStats.summary")}</p>
        <p className="mt-2 text-[13px] text-muted">{t("settings.usageStats.changeAnytime")} <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{t("settings.usageStats.privacyDetails")}</a></p>
        <div className="mt-4">{showing ? <NextPing /> : <button type="button" className="text-[13px] text-muted underline underline-offset-2 hover:text-fg" onClick={() => setShowing(true)}>{t("settings.usageStats.previewPayload")}</button>}</div>
        <div className="mt-5 flex justify-end gap-2">
          <Pill variant="soft" onClick={() => answer(false)}>{t("settings.usageStats.noThanks")}</Pill>
          <Pill onClick={() => answer(true)}>{t("settings.usageStats.share")}</Pill>
        </div>
      </div>
    </Modal>}
  </>;
}
