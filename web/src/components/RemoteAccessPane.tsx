import { useEffect, useState } from "react";
import { Copy, ExternalLink, RefreshCw } from "lucide-react";
import { api, type AccessState } from "../lib/api";
import { toast } from "../store";
import { QrCode } from "./QrCode";
import { message } from "./RemoteAccess";
import { Group, Row } from "./SettingsParts";
import { IconButton, Pill, Spinner, Switch } from "./ui";
import { useT } from "../i18n";

const ACCESS_GUIDE = "https://github.com/swk-tools/threebot/blob/main/docs/cloudflare-access.md";

function withCode(template: string, token: string, value: string) {
  const parts = template.split(token);
  if (parts.length !== 2) return template;
  return <>{parts[0]}<code>{value}</code>{parts[1]}</>;
}

function CopyableAddress({ url }: { url: string }) {
  const t = useT();
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast(t("common.linkCopied")); } catch { toast(text); }
  };
  return <span className="mt-1 flex min-w-0 items-center gap-1.5">
    <a href={url} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate text-accent underline-offset-2 hover:underline">{url}</a>
    <IconButton type="button" onClick={() => void copy(url)} aria-label={t("common.copyLink")} title={t("common.copyLink")} className="size-7 shrink-0"><Copy size={14} /></IconButton>
  </span>;
}

function Link({ href, children }: { href: string; children: React.ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-3 py-1.5 text-[13px] hover:bg-active">{children}<ExternalLink size={13} aria-hidden="true" /></a>;
}

export function Address({ url }: { url: string }) {
  return <CopyableAddress url={url} />;
}

/** `divider` draws the line under it when another row follows. */
function ScanLink({ url, divider }: { url: string; divider?: boolean }) {
  const t = useT();
  const onThisLink = new URL(url).origin === window.location.origin;
  return <div className={`items-center gap-3 px-5 pb-3.5 text-[12.5px] leading-5 text-muted ${divider ? "border-b border-line" : ""} ${onThisLink ? "hidden sm:flex" : "flex"}`}>
    <QrCode url={url} className="size-36" />
    <p>{t("settings.remoteAccess.scanQrPrompt")}</p>
  </div>;
}

/** Settings → Remote access: the one-click Tailscale and Cloudflare setups. */
export function RemoteAccessPane() {
  const t = useT();
  const [state, setState] = useState<AccessState | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [password, setPassword] = useState("");

  const load = async () => {
    try { setState(await api.access()); setError(""); } catch (e) { setError(message(e)); }
  };
  /** After a change that failed: what is really on, with the reason left on screen. */
  const reread = async () => {
    try { setState(await api.access()); } catch { /* the failure already shows */ }
  };
  useEffect(() => { void load(); }, []);

  const act = async (name: string, run: () => Promise<AccessState>) => {
    setBusy(name);
    try { setState(await run()); setError(""); }
    catch (e) { setError(message(e)); void reread(); }
    finally { setBusy(null); }
  };

  if (!state) return <>{error ? <p role="alert" className="text-[13px] text-danger">{error}</p> : <div role="status" className="grid h-24 place-items-center"><Spinner /></div>}</>;
  const passwordRow = (
    <Row title={t("settings.remoteAccess.passwordTitle")} desc={state.password.fromEnv ? t("settings.remoteAccess.passwordFromEnvDesc") : state.password.set ? t("settings.remoteAccess.passwordSetDesc") : state.localOnly ? t("settings.remoteAccess.passwordLocalOnlyDesc") : t("settings.remoteAccess.passwordRequiredDesc")}>
      {!state.password.fromEnv && <form className="flex max-w-full flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); const value = password; setPassword(""); void act("password", () => api.setPassword(value)); }}>
        <input type="password" autoComplete="new-password" aria-label={state.password.set ? t("settings.remoteAccess.newPasswordPlaceholder") : t("settings.remoteAccess.passwordPlaceholder")} placeholder={state.password.set ? t("settings.remoteAccess.newPasswordPlaceholder") : t("settings.remoteAccess.passwordPlaceholder")} minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} className="settings-input w-40" />
        <Pill type="submit" variant="soft" disabled={busy !== null || password.length < 8}>{busy === "password" ? t("common.saving") : t("common.save")}</Pill>
      </form>}
    </Row>
  );
  if (state.localOnly) return <>
    <p className="mb-5 text-[13px] leading-5 text-muted">{t("settings.remoteAccess.localOnlyNote")}</p>
    {error && <p role="alert" className="mb-4 text-[13px] text-danger">{error}</p>}
    <Group title={t("settings.remoteAccess.localSignInGroup")}>{passwordRow}</Group>
  </>;
  const ts = state.tailscale, tunnel = state.tunnel;

  const tsError = !ts.running ? ts.error?.trim() : "";
  let tsDesc: React.ReactNode, tsAction: React.ReactNode = null;
  if (ts.fromEnv) tsDesc = <>{t("settings.remoteAccess.tailscaleFromEnv")}{ts.url && <Address url={ts.url} />}{tsError && <span className="mt-1 block break-words font-mono text-[11.5px]">{tsError}</span>}</>;
  else if (!ts.installed) { tsDesc = t("settings.remoteAccess.tailscaleNotInstalled"); tsAction = <Link href="https://tailscale.com/download">{t("settings.remoteAccess.tailscaleGet")}</Link>; }
  else if (ts.needsLogin) { tsDesc = t("settings.remoteAccess.tailscaleNeedsLogin"); tsAction = ts.authUrl ? <Link href={ts.authUrl}>{t("common.signIn")}</Link> : <span className="text-[12.5px] text-muted">{t("settings.remoteAccess.tailscaleOpenAndSignIn")}</span>; }
  else if (!ts.running) tsDesc = tsError
    ? <>{t("settings.remoteAccess.tailscaleUnreachable")}<span className="mt-1 block break-words font-mono text-[11.5px]">{tsError}</span></>
    : t("settings.remoteAccess.tailscaleNotRunning");
  else if (!ts.https) { tsDesc = t("settings.remoteAccess.tailscaleHttpsOff"); tsAction = <Link href="https://login.tailscale.com/admin/dns">{t("settings.remoteAccess.tailscaleTurnOnHttps")}</Link>; }
  else if (ts.enabled && ts.url) {
    tsDesc = <>{ts.serving === false ? t("settings.remoteAccess.tailscaleNotServing") : t("settings.remoteAccess.tailscaleEnabledDesc", { users: ts.users.join(", ") })}<Address url={ts.url} /></>;
    tsAction = <Pill variant="soft" disabled={busy !== null} onClick={() => void act("tailscale", () => api.tailscale(false))}>{busy === "tailscale" ? t("common.turningOff") : t("common.turnOff")}</Pill>;
  } else {
    tsDesc = ts.login ? t("settings.remoteAccess.tailscaleOffDesc", { user: ts.login }) : t("settings.remoteAccess.tailscaleOffDescSelf");
    tsAction = <Pill disabled={busy !== null} onClick={() => void act("tailscale", () => api.tailscale(true))}>{busy === "tailscale" ? t("common.settingUp") : t("common.turnOn")}</Pill>;
  }

  // The shared URL rides on the Tailscale link, so it is only offered once that link is on.
  const service = (ts.fromEnv || ts.enabled) && ts.running && ts.https && ts.service?.supported ? ts.service : null;
  let serviceDesc: React.ReactNode = null;
  if (service) {
    const label = service.name.replace(/^svc:/, "");
    if (!service.enabled) serviceDesc = <>{t("settings.remoteAccess.serviceDesc")}
      {!service.tagged && <><span className="mt-1 block">{t("settings.remoteAccess.serviceNeedsTag")}</span>
        <span className="mt-2 flex text-fg"><Link href="https://login.tailscale.com/admin/machines">{t("settings.pane.machines")}</Link></span></>}</>;
    else if (!service.serving) serviceDesc = <>{t("settings.remoteAccess.serviceNotServing")}{service.url && <Address url={service.url} />}</>;
    else if (!service.approved) serviceDesc = <>{withCode(t("settings.remoteAccess.serviceWaitingApproval", { label: "__CODE__" }), "__CODE__", label)}{service.url && <Address url={service.url} />}
      <span className="mt-2 flex flex-wrap items-center gap-2 text-fg"><Link href="https://login.tailscale.com/admin/services">{t("settings.remoteAccess.tailscaleServicesLink")}</Link>
        <Pill variant="soft" disabled={busy !== null} onClick={() => void act("check", api.access)}>{busy === "check" ? t("common.checking") : t("common.checkAgain")}</Pill></span></>;
    else serviceDesc = <>{t("settings.remoteAccess.serviceReady")}{service.url && <Address url={service.url} />}</>;
  }

  return <>
    <p className="mb-5 text-[13px] leading-5 text-muted">{t("settings.remoteAccess.intro")}</p>
    {error && <p role="alert" className="mb-4 rounded-xl bg-danger/10 px-3.5 py-3 text-[13px] text-danger">{error}</p>}
    <Group title={t("settings.remoteAccess.tailscaleGroup")}>
      <Row title="Tailscale" desc={tsDesc}>
        {tsAction}
        {!ts.enabled && !ts.fromEnv && <IconButton type="button" onClick={() => void act("check", api.access)} aria-label={t("common.checkAgain")} title={t("common.checkAgain")} className="size-8"><RefreshCw size={14} /></IconButton>}
      </Row>
      {(ts.fromEnv || (ts.enabled && ts.https)) && ts.serving !== false && ts.url && <ScanLink url={ts.url} divider={Boolean(service)} />}
      {service && <Row title={t("settings.remoteAccess.tailscaleFailover")} desc={serviceDesc}>
        <Switch checked={service.enabled} onChange={(on) => void act("service", () => api.tailscaleService(on))} label={t("settings.remoteAccess.sharedFailoverLabel")} busy={busy === "service"} disabled={busy !== null} />
      </Row>}
    </Group>
    <Group title={t("settings.remoteAccess.cloudflareAccessGroup")}>
      <Row title={t("settings.remoteAccess.cloudflareAccessTitle")} desc={state.cloudflareAccess ? <>{t("settings.remoteAccess.cloudflareAccessEnabled", { emails: state.cloudflareAccess.emails.join(", ") })}{state.cloudflareAccess.url && <Address url={state.cloudflareAccess.url} />}</> : t("settings.remoteAccess.cloudflareAccessDesc")}>
        {!state.cloudflareAccess && <Link href={ACCESS_GUIDE}>{t("common.guide")}</Link>}
      </Row>
      {state.cloudflareAccess?.url && <ScanLink url={state.cloudflareAccess.url} />}
    </Group>
    <Group title={t("settings.remoteAccess.cloudflareLinkGroup")}>
      {passwordRow}
      <Row title={t("settings.remoteAccess.cloudflareLinkTitle")} desc={(tunnel.url ? undefined : tunnel.error ?? t("settings.remoteAccess.cloudflareLinkDesc"))}>
        {tunnel.enabled
          ? <Pill variant="soft" disabled={busy !== null} onClick={() => void act("tunnel", () => api.tunnel(false))}>{busy === "tunnel" ? t("common.turningOff") : t("common.turnOff")}</Pill>
          : <Pill disabled={busy !== null || !state.password.set} title={state.password.set ? undefined : t("settings.remoteAccess.setPasswordFirst")} onClick={() => void act("tunnel", () => api.tunnel(true))}>{busy === "tunnel" ? (tunnel.available ? t("common.starting") : t("settings.remoteAccess.downloadingCloudflared")) : t("common.turnOn")}</Pill>}
      </Row>
      {tunnel.url && <div className="px-5 pb-3.5 text-[12.5px] text-muted">{t("settings.remoteAccess.cloudflareLinkWarning")}<Address url={tunnel.url} /></div>}
      {!state.landingOnly && tunnel.enabled && tunnel.url && <ScanLink url={tunnel.url} />}
    </Group>
  </>;
}
