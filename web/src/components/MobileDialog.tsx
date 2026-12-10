import { useEffect, useState } from "react";
import { api, type AccessState } from "../lib/api";
import { mobileLink, type MobileLink } from "../lib/mobileLink";
import { openDialog, useApp } from "../store";
import { QrCode } from "./QrCode";
import { Address } from "./RemoteAccessPane";
import { Modal, Pill, Spinner } from "./ui";
import { useT } from "../i18n";

/** Opens Settings › Remote access in place of this dialog. */
function openRemoteAccess() {
  useApp.setState({ settingsPane: "access" });
  openDialog("settings");
}

function Steps({ items }: { items: string[] }) {
  return <ol className="space-y-2">
    {items.map((text, index) => <li key={index} className="flex items-start gap-2.5 text-[13px] leading-5">
      <span aria-hidden="true" className="mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full bg-hover text-[11px] text-muted">{index + 1}</span>
      <span className="min-w-0">{text}</span>
    </li>)}
  </ol>;
}

function Option({ title, badge, text, items }: { title: string; badge?: string; text: string; items: string[] }) {
  return <div className="rounded-xl border border-line p-3.5">
    <div className="flex items-center gap-2">
      <span className="text-[14px] font-medium">{title}</span>
      {badge && <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{badge}</span>}
    </div>
    <p className="mt-1 text-[12.5px] leading-5 text-muted">{text}</p>
    <div className="mt-3"><Steps items={items} /></div>
  </div>;
}

function LinkView({ link }: { link: MobileLink }) {
  const t = useT();
  if (link.kind === "none") return <>
    <div className="min-h-0 overflow-y-auto p-4">
      <p className="text-[13px] leading-5 text-muted">{t("settings.mobile.chooseMethodIntro")}</p>
      <div className="mt-3 space-y-3">
        <Option title="Tailscale" badge={t("common.recommended")} text={t("settings.mobile.tailscaleDesc")}
          items={[t("settings.mobile.tailscaleStep1"), t("settings.mobile.tailscaleStep2"), t("settings.mobile.tailscaleStep3")]} />
        <Option title={t("settings.remoteAccess.cloudflareLinkTitle")} text={t("settings.mobile.cloudflareDesc")}
          items={[t("settings.mobile.cloudflareStep1"), t("settings.mobile.cloudflareStep2")]} />
      </div>
    </div>
    <div className="shrink-0 border-t border-line p-3">
      <Pill className="h-10 w-full" onClick={openRemoteAccess}>{t("settings.mobile.openRemoteAccess")}</Pill>
    </div>
  </>;
  return <div className="min-h-0 overflow-y-auto p-4">
    <p className="mb-4 text-[13px] leading-5 text-muted">{t("settings.mobile.scanWithCamera")}</p>
    <div className="flex flex-col items-center gap-2"><QrCode url={link.url} className="size-[184px]" /><Address url={link.url} /></div>
    {link.kind === "tailscale" ? <>
      <div className="mt-4"><Steps items={[t("settings.mobile.tailscaleConnectedStep1"), t("settings.mobile.tailscaleConnectedStep2"), t("settings.mobile.tailscaleConnectedStep3")]} /></div>
      <p className="mt-4 text-[12.5px] leading-5 text-muted">{t("settings.mobile.tailscalePrivateNote")}</p>
      <p className="mt-2 text-[12.5px] text-muted">{t("settings.mobile.cantUseTailscale")} <button type="button" onClick={openRemoteAccess} className="text-accent underline-offset-2 hover:underline">{t("settings.mobile.useCloudflareInstead")}</button></p>
    </> : <>
      <div className="mt-4"><Steps items={[t("settings.mobile.cloudflareConnectedStep1"), t("settings.mobile.cloudflareConnectedStep2")]} /></div>
      <p className="mt-4 text-[12.5px] leading-5 text-muted">{t("settings.mobile.cloudflarePublicNote")}</p>
    </>}
  </div>;
}

/** Account menu → "Get Threebot for mobile": a QR code that opens Threebot on the phone. */
export function MobileDialog() {
  const t = useT();
  const [state, setState] = useState<AccessState | null>(null);
  const [error, setError] = useState("");
  const load = async () => {
    try { setState(await api.access()); setError(""); }
    catch (e) { setError(e instanceof Error ? e.message : t("common.error")); }
  };
  useEffect(() => { void load(); }, []);

  return <Modal title={t("nav.getMobileApp")} onClose={() => openDialog(null)} className="w-[420px] max-w-full">
    {!state
      ? <div className="min-h-0 overflow-y-auto p-4">
        {error
          ? <div className="flex flex-col items-center gap-3 py-6 text-center">
            <p role="alert" className="text-[13px] text-danger">{error}</p>
            <Pill onClick={() => void load()}>{t("common.retry")}</Pill>
          </div>
          : <div role="status" className="grid h-24 place-items-center"><Spinner size={18} /></div>}
      </div>
      : state.localOnly
        ? <div className="min-h-0 overflow-y-auto p-4"><p className="text-[13px] leading-5 text-muted">{t("settings.mobile.localOnlyNote")}</p></div>
        : <LinkView link={mobileLink(state)} />}
  </Modal>;
}
