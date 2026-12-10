// Settings → Machines: every machine T3 links or Tailscale discovers, zero-code direct pairing
// via T3's peerLinks.pairClient, where Bots do coding work, and Threebot peer-node sync/failover.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Laptop, RefreshCw, Server, Sparkles } from "lucide-react";
import { api } from "../lib/api";
import type { CodingMachine, CodingWork, Machine } from "../lib/types";
import { Group, Row, Select } from "./SettingsParts";
import { Pill, Spinner } from "./ui";
import { machineDot } from "./MachineBadge";
import { HostResourcesBadge } from "./HostResourcesBadge";
import { loadMachines, refreshBots, toast, useApp } from "../store";
import { useFormat, useT, type Formatters } from "../i18n";

export const LOCAL: CodingMachine = { environmentId: "local", label: "This machine" };

function withCode(template: string, token: string, value: string) {
  const parts = template.split(token);
  if (parts.length !== 2) return template;
  return <>{parts[0]}<code>{value}</code>{parts[1]}</>;
}

function relativeAge(at: string, format: Formatters): string {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return "";
  const diffHours = Math.abs(Date.now() - ms) / 3_600_000;
  if (diffHours < 48) return format.formatRelativeTime(ms, { style: "short" });
  return format.formatDate(ms);
}

/** A machine select for "Where coding work runs": this machine, or one T3 links. */
export function MachineSelect({ label, value, onChange, machines, allowEmpty, inSettings }: {
  label: string; value: CodingMachine | null; onChange: (machine: CodingMachine | null) => void; machines: Machine[]; allowEmpty?: string; inSettings?: boolean;
}) {
  const t = useT();
  const options: CodingMachine[] = [LOCAL, ...machines.filter((m) => !m.local).map((m) => ({ environmentId: m.environmentId, label: m.label }))];
  const displayLabel = (option: CodingMachine) => (option.environmentId === LOCAL.environmentId ? t("bots.create.thisMachine") : option.label);
  // A saved machine T3 no longer lists stays selectable, so the setting isn't lost without a word.
  if (value && !options.some((o) => o.environmentId === value.environmentId)) options.push({ ...value, label: t("settings.machines.notLinkedOption", { label: value.label }) });
  const change = (id: string) => onChange(options.find((option) => option.environmentId === id) ?? null);
  if (inSettings) {
    const pairs: (readonly [string, string])[] = options.map((option) => [option.environmentId, displayLabel(option)]);
    if (allowEmpty !== undefined) pairs.unshift(["", allowEmpty]);
    return <Select label={label} className="max-w-48" value={value?.environmentId ?? ""} onChange={change} options={pairs} />;
  }
  return <select aria-label={label} value={value?.environmentId ?? ""} onChange={(event) => change(event.target.value)}
    className="h-8 max-w-48 rounded-lg border border-line bg-elevated px-2 text-[13px] outline-none">
    {allowEmpty !== undefined && <option value="">{allowEmpty}</option>}
    {options.map((option) => <option key={option.environmentId} value={option.environmentId}>{displayLabel(option)}</option>)}
  </select>;
}

/** Preferred machine, and where work goes while it's away. `inherit` adds "use the default" (per Bot). */
export function CodingWorkRows({ value, onChange, machines, inherit, inSettings }: { value: CodingWork | null; onChange: (work: CodingWork | null) => void; machines: Machine[]; inherit?: string; inSettings?: boolean }) {
  const t = useT();
  const custom = !inherit || value !== null;
  const preferred = custom ? value?.preferred ?? LOCAL : null;
  const preferredLabel = preferred?.environmentId === LOCAL.environmentId ? t("bots.create.thisMachine") : preferred?.label ?? "";
  return <>
    <Row title={t("settings.machines.preferredTitle")} desc={t("settings.machines.preferredDesc")}>
      <MachineSelect inSettings={inSettings} label={t("settings.machines.preferredTitle")} value={preferred} machines={machines} allowEmpty={inherit}
        onChange={(machine) => onChange(machine ? { preferred: machine, fallback: machine.environmentId === LOCAL.environmentId ? null : value?.fallback ?? LOCAL } : null)} />
    </Row>
    {preferred && preferred.environmentId !== LOCAL.environmentId && <Row title={t("settings.machines.fallbackTitle")} desc={t("settings.machines.fallbackDesc", { machine: preferredLabel })}>
      <MachineSelect inSettings={inSettings} label={t("settings.machines.fallbackMachineLabel")} value={value?.fallback ?? LOCAL} machines={machines.filter((m) => m.environmentId !== preferred.environmentId)}
        onChange={(machine) => onChange({ preferred, fallback: machine ?? LOCAL })} />
    </Row>}
  </>;
}

function PairRow({ machine }: { machine: Machine }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const autoPair = async () => {
    setBusy(true);
    try { await api.autoPairMachine(machine.environmentId); toast(t("settings.machines.connectedDirectToast", { machine: machine.label })); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : t("settings.machines.autoConnectError")); setOpen(true); }
    finally { setBusy(false); }
  };
  const pair = async () => {
    setBusy(true);
    try { await api.pairMachine(machine.environmentId, code.trim()); setOpen(false); setCode(""); toast(t("settings.machines.pairedToast", { machine: machine.label })); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : t("settings.machines.pairError")); }
    finally { setBusy(false); }
  };
  const unpair = async () => {
    setBusy(true);
    try { await api.unpairMachine(machine.environmentId); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : t("settings.machines.unpairError")); }
    finally { setBusy(false); }
  };
  if (machine.paired) return <Pill variant="ghost" disabled={busy} onClick={() => void unpair()}>{t("settings.machines.unpair")}</Pill>;
  if (machine.route === "direct") return null;
  if (open) {
    return <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); void pair(); }}>
      <input aria-label={t("settings.machines.pairingCodeAria", { machine: machine.label })} autoFocus value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("settings.machines.pairingCodePlaceholder")} className="settings-input w-32" />
      <Pill type="submit" disabled={busy || !code.trim()}>{busy ? t("settings.machines.pairing") : t("settings.machines.pair")}</Pill>
    </form>;
  }
  if (machine.canAutoPair) {
    return <div className="flex items-center gap-1.5">
      <Pill variant="soft" disabled={busy} onClick={() => void autoPair()} title={t("settings.machines.connectDirectTitle")}>
        <Sparkles size={13} /> {busy ? t("common.connecting") : t("common.connect")}
      </Pill>
    </div>;
  }
  return <Pill variant="soft" disabled={machine.status !== "online"} onClick={() => setOpen(true)} title={machine.status === "online" ? t("settings.machines.pairOnlineTitle") : t("settings.machines.pairOfflineTitle")}>{t("settings.machines.pair")}</Pill>;
}

function MachineRow({ machine }: { machine: Machine }) {
  const t = useT();
  const format = useFormat();
  const Icon = machine.laptop ? Laptop : Server;
  const seenText = machine.local
    ? t("bots.create.thisMachine")
    : machine.status === "online"
      ? t("settings.machines.seenJustNow")
      : machine.lastSeenAt && Number.isFinite(Date.parse(machine.lastSeenAt))
        ? t("settings.machines.lastSeen", { when: relativeAge(machine.lastSeenAt, format) })
        : t("settings.machines.seenNever");
  const details = [
    seenText,
    machine.t3Version ? t("settings.machines.t3Version", { version: machine.t3Version }) : t("settings.machines.t3VersionUnknown"),
    machine.threebotVersion ? t("settings.machines.threebotVersion", { version: machine.threebotVersion }) : machine.local ? null : t("settings.machines.noThreebotDetected"),
    machine.tailscaleHost ? "Tailscale" : null,
    machine.canHandoff ? t("settings.machines.handoffReady") : null,
  ].filter(Boolean).join(" · ");
  const statusLabel = machine.status === "online"
    ? t("common.online")
    : machine.status === "asleep"
      ? t("common.asleep")
      : machine.status === "unreachable"
        ? t("settings.machines.statusUnreachable")
        : t("settings.machines.statusExpired");
  const routeText = machine.route === "local"
    ? t("settings.machines.routeLocal")
    : machine.route === "direct"
      ? t("settings.machines.routeDirect")
      : machine.route === "linked"
        ? t("settings.machines.routeLinked")
        : t("settings.machines.routeNone");
  return <div className="machine-row flex items-start gap-3 px-5 py-3.5" data-machine={machine.environmentId} data-machine-status={machine.status}>
    <span className="mt-0.5 grid size-8 flex-none place-items-center rounded-[10px] border border-line text-muted"><Icon size={16} /></span>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2 text-[14.5px]">
        <span className="font-medium">{machine.label}</span>
        <span className={clsx("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px]", machine.status === "online" ? "bg-success/15 text-success" : machine.status === "asleep" ? "bg-attention/15 text-attention" : "bg-danger/15 text-danger")}>
          <span aria-hidden="true" className={clsx("size-1.5 rounded-full", machineDot(machine.status))} />{statusLabel}
        </span>
        {machine.local && <HostResourcesBadge />}
      </div>
      <div className="mt-0.5 text-[12.5px] text-muted">{details}</div>
      <div className="mt-0.5 text-[12px] text-muted">{routeText}</div>
    </div>
    {!machine.local && <PairRow machine={machine} />}
  </div>;
}

function ClusterSyncGroup({ machines }: { machines: Machine[] }) {
  const t = useT();
  const format = useFormat();
  const [cluster, setCluster] = useState<{ enabled: boolean; peers: Array<{ id: string; label: string; url: string; lastSyncedAt: string | null; lastError: string | null }> } | null>(null);
  const [joinCode, setJoinCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [joining, setJoining] = useState(false);
  const [peerUrl, setPeerUrl] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = () => void api.clusterStatus().then(setCluster).catch(() => {});
  useEffect(() => { reload(); }, []);

  const candidates = machines.filter((m) => !m.local && m.threebotUrl);
  useEffect(() => {
    if (!peerUrl && candidates[0]?.threebotUrl) setPeerUrl(candidates[0].threebotUrl);
  }, [candidates, peerUrl]);

  if (!cluster?.enabled) return null;

  const makeCode = async () => {
    setBusy(true);
    try { setJoinCode(await api.clusterCreateJoinCode()); }
    catch (e) { toast(e instanceof Error ? e.message : t("settings.machines.createJoinCodeError")); }
    finally { setBusy(false); }
  };
  const submitJoin = async () => {
    setBusy(true);
    try {
      await api.clusterJoin(peerUrl.trim(), codeInput.trim());
      setJoining(false); setCodeInput("");
      toast(t("settings.machines.joinedClusterToast"));
      reload();
      void refreshBots();
    } catch (e) { toast(e instanceof Error ? e.message : t("settings.machines.joinNodeError")); }
    finally { setBusy(false); }
  };
  const syncNow = async () => {
    setBusy(true);
    try {
      const { results } = await api.clusterSync();
      const ok = results.filter((r) => !r.error).length;
      toast(results.length ? t("settings.machines.syncedNodesToast", { ok, count: results.length }) : t("settings.machines.noPeersToSyncToast"));
      reload();
      void refreshBots();
    } catch (e) { toast(e instanceof Error ? e.message : t("settings.machines.syncFailedToast")); }
    finally { setBusy(false); }
  };

  return <Group title={t("settings.machines.clusterTitle")}>
    <div className="px-5 py-3.5 text-[12.5px] text-muted">
      {t("settings.machines.clusterDesc")}
    </div>
    {cluster.peers.map((peer) => (
      <div key={peer.url} className="flex items-center gap-3 border-t border-line px-5 py-3 text-[13px]">
        <div className="min-w-0 flex-1">
          <div className="font-medium">{peer.label}</div>
          <div className="truncate font-mono text-[11.5px] text-muted">{peer.url} · {peer.lastError ? peer.lastError : peer.lastSyncedAt && Number.isFinite(Date.parse(peer.lastSyncedAt)) ? t("settings.machines.syncedAt", { when: relativeAge(peer.lastSyncedAt, format) }) : t("settings.machines.syncedNever")}</div>
        </div>
        <Pill variant="ghost" disabled={busy} onClick={() => void api.clusterRemovePeer(peer.url).then(reload)}>{t("common.remove")}</Pill>
      </div>
    ))}
    {joinCode && (
      <div className="border-t border-line px-5 py-3 text-[12.5px]">
        <div className="text-muted">{t("settings.machines.joinCodePrompt")}</div>
        <div className="mt-1.5 select-all font-mono text-[14px] font-medium">{joinCode.code}</div>
      </div>
    )}
    {joining && (
      <form className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3" onSubmit={(e) => { e.preventDefault(); void submitJoin(); }}>
        <input aria-label={t("settings.machines.peerUrlLabel")} value={peerUrl} onChange={(e) => setPeerUrl(e.target.value)} placeholder="https://truenas.ts.net:8443" className="settings-input min-w-48 flex-1" />
        <input aria-label={t("settings.machines.joinCodeLabel")} value={codeInput} onChange={(e) => setCodeInput(e.target.value)} placeholder="TB-XXXXXX-..." className="settings-input w-44 font-mono" />
        <Pill type="submit" disabled={busy || !peerUrl.trim() || !codeInput.trim()}>{busy ? t("settings.machines.joining") : t("settings.machines.join")}</Pill>
        <Pill variant="ghost" type="button" onClick={() => setJoining(false)}>{t("common.cancel")}</Pill>
      </form>
    )}
    <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
      <Pill variant="soft" disabled={busy} onClick={() => void makeCode()}>{t("settings.machines.generateJoinCode")}</Pill>
      <Pill variant="soft" disabled={busy} onClick={() => setJoining((v) => !v)}>{t("settings.machines.joinAnotherNode")}</Pill>
      {cluster.peers.length > 0 && <Pill variant="ghost" disabled={busy} onClick={() => void syncNow()}><RefreshCw size={13} /> {t("settings.machines.syncNow")}</Pill>}
    </div>
  </Group>;
}

export function MachinesPane({ save }: { save: (patch: { codingWork: CodingWork | null }) => Promise<boolean> }) {
  const t = useT();
  const machines = useApp((s) => s.machines);
  const settings = useApp((s) => s.settings);
  const [state, setState] = useState<{ loading: boolean; linksSupported: boolean }>({ loading: true, linksSupported: true });
  useEffect(() => { void loadMachines(true).then((result) => setState({ loading: false, linksSupported: result?.linksSupported ?? false })); }, []);
  const list = machines ?? [];
  return <>
    <p className="mb-4 text-[13px] text-muted">{t("settings.machines.intro")}</p>
    {!state.loading && !state.linksSupported && <div role="note" className="mb-4 rounded-xl bg-active p-3.5 text-[13px] text-muted">{t("settings.machines.linksUnsupported")}</div>}
    <Group title={t("settings.pane.machines")}>
      {machines === null ? <div role="status" className="grid h-20 place-items-center"><Spinner /></div> : list.map((machine) => <MachineRow key={machine.environmentId} machine={machine} />)}
      {machines !== null && list.length === 1 && <div className="px-5 py-3.5 text-[12.5px] text-muted">{t("settings.machines.noOtherMachines")}</div>}
    </Group>
    <Group title={t("bots.details.codingWorkTitle")}>
      <CodingWorkRows inSettings value={settings?.codingWork ?? null} machines={list} onChange={(codingWork) => void save({ codingWork })} />
    </Group>
    <ClusterSyncGroup machines={list} />
    <p className="text-[12.5px] text-muted">{withCode(t("settings.machines.footerNote", { command: "__CODE__" }), "__CODE__", "t3 auth pairing create")}</p>
  </>;
}
