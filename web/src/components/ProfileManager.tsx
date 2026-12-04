import { useEffect, useRef, useState } from "react";
import { Archive, ArrowUpRight, BookOpen, BriefcaseBusiness, Check, Code, Download, Pencil, Plus, RefreshCw, RotateCcw, Star, Trash2, Upload, UserRound } from "lucide-react";
import { api, type EditProfilePatch, type ProfileAvatar, type ProfileColor, type ProfileConnection, type ProfileDirectory, type UserProfile } from "../lib/api";
import { Modal, Pill } from "./ui";

const palette: Record<ProfileColor, string> = {
  slate: "#64748b", blue: "#2563eb", green: "#15803d", purple: "#7e22ce", rose: "#be185d", amber: "#a16207",
};
const avatarIcons = { person: UserRound, work: BriefcaseBusiness, book: BookOpen, code: Code, star: Star };
const avatarChoices: [ProfileAvatar, string][] = [["initials", "Initials"], ["person", "Person"], ["work", "Briefcase"], ["book", "Book"], ["code", "Code"], ["star", "Star"]];

export type ProfilePane = "manage" | "pick" | "add" | { edit: UserProfile } | { archive: UserProfile } | { delete: UserProfile } | { token: UserProfile };
type Props = {
  pane: ProfilePane; setPane: (pane: ProfilePane | null) => void; directory: ProfileDirectory;
  setDirectory: (directory: ProfileDirectory) => void; startup: boolean; setStartup: (value: boolean) => void;
};

export function profileDestination(profile: UserProfile) {
  const url = new URL(profile.url);
  if (profile.id === "personal") url.searchParams.set("profiles", "switch");
  return url.href;
}

export function ProfileIcon({ profile, small = false }: { profile: UserProfile; small?: boolean }) {
  const initials = Array.from(profile.name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()).slice(0, 2);
  const Icon = profile.avatar && profile.avatar !== "initials" ? avatarIcons[profile.avatar] : undefined;
  return <span aria-hidden="true" className={`grid shrink-0 place-items-center rounded-full font-semibold text-white ${small ? "size-6 text-[10px]" : "size-11"}`}
    style={{ backgroundColor: palette[profile.color ?? "slate"] }}>{Icon ? <Icon size={small ? 13 : 21} /> : initials}</span>;
}

const connectionLabels: Record<ProfileConnection["status"], string> = {
  connected: "Connected", offline: "Offline", "different-environment": "Environment changed",
  "token-required": "Token rejected", unchecked: "Sign-in unverified", archived: "Archived",
};

function T3Connection({ connection, loading, archived }: { connection?: ProfileConnection; loading: boolean; archived?: boolean }) {
  const state = archived ? "archived" : connection?.status;
  const unavailable = connection?.gateway === "unavailable";
  const color = state === "connected" ? "bg-success" : state === "archived" || !state ? "bg-muted" : "bg-attention";
  const diagnostic = connection?.gatewayError ?? connection?.managedT3?.lastError ?? null;
  const retryText = connection?.retryInMs ? `Retrying in ${Math.ceil(connection.retryInMs / 1000)}s` : null;
  return <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-line px-3 py-2 text-xs">
    <div className="min-w-0">
      <div className="truncate font-medium" title={connection?.label ?? undefined}>T3 Code{connection?.label ? ` · ${connection.label}` : ""}</div>
      {connection && <div className="truncate text-muted" title={connection.url}>{new URL(connection.url).host}{connection.version ? ` · ${connection.version}` : ""}</div>}
    </div>
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted">
      <span className="inline-flex shrink-0 items-center gap-1.5">
        <span aria-hidden="true" className={`size-2 rounded-full ${color}`} />
        {state ? connectionLabels[state] : loading ? "Checking…" : "Status unavailable"}
      </span>
      {unavailable && <span className="font-medium text-attention">Threebot unavailable</span>}
      {connection?.managedT3 && (
        <span className={connection.managedT3.running ? "text-success" : "text-attention"}>
          {connection.managedT3.running ? "Managed T3 running" : "Managed T3 stopped"}
        </span>
      )}
    </div>
    {(diagnostic || retryText) && (
      <div role="status" className="w-full text-[11.5px] text-danger">
        {[diagnostic, retryText].filter(Boolean).join(" · ")}
      </div>
    )}
  </div>;
}

export function ProfileManager({ pane, setPane, directory, setDirectory, startup, setStartup }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [connections, setConnections] = useState<Record<string, ProfileConnection>>({});
  const [checking, setChecking] = useState(false);
  const [checkCount, setCheckCount] = useState(0);
  const importInputRef = useRef<HTMLInputElement>(null);
  const importTargetRef = useRef<UserProfile | null>(null);
  const showingList = pane === "manage" || pane === "pick";
  useEffect(() => {
    if (!showingList) return;
    const request = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function check(remaining: number) {
      try {
        const result = await api.profileConnections(request.signal);
        if (request.signal.aborted) return;
        const connections = result.connections ?? {};
        setConnections(connections);
        // A restored gateway can still be starting when the profile edit returns.
        if (remaining > 0 && Object.values(connections).some(connection => connection.gateway === "unavailable")) {
          retry = setTimeout(() => void check(remaining - 1), 1000);
        }
      } catch {
        if (!request.signal.aborted) setConnections({});
      } finally {
        if (!request.signal.aborted) setChecking(false);
      }
    }
    setChecking(true);
    void check(6);
    return () => { request.abort(); clearTimeout(retry); };
  }, [showingList, directory, checkCount]);
  const close = () => { if (!busy) setPane(null); };
  const openPane = (next: ProfilePane) => { setError(""); setNotice(""); setPane(next); };
  const manage = () => openPane("manage");
  const update = async (operation: () => Promise<ProfileDirectory>) => {
    setBusy(true); setError(""); setNotice("");
    try { setDirectory(await operation()); manage(); }
    catch (error) { setError(error instanceof Error ? error.message : "Couldn't update profiles"); }
    finally { setBusy(false); }
  };
  const handleImportFile = async (file: File | undefined) => {
    const target = importTargetRef.current;
    importTargetRef.current = null;
    if (!file || !target) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await api.importProfile(target.id, file);
      const next = await api.profiles().catch(() => null);
      if (next && Array.isArray(next.entries)) setDirectory(next);
      setCheckCount(count => count + 1);
      setNotice(`Imported backup for ${target.name}${result.restored.length ? ` (${result.restored.join(", ")})` : ""}.`);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn't import profile backup");
    } finally {
      setBusy(false);
    }
  };

  const title = pane === "pick" ? "Choose a profile" : pane === "manage" ? "Manage profiles" :
    pane === "add" ? "Add profile" : "edit" in pane ? "Edit profile" : "token" in pane ? "Renew T3 Code token" :
    "delete" in pane ? "Delete profile" : "Archive profile";
  return <Modal title={title} label={title} onClose={close} onBack={!busy && title !== "Manage profiles" && title !== "Choose a profile" ? manage : undefined}
    className="w-[min(94vw,610px)]">
    <div className="space-y-4 p-4 sm:p-6">
      {error && <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-[13px] text-danger">{error}</p>}
      {notice && <p role="status" className="rounded-xl bg-success/10 px-3 py-2 text-[13px] text-success">{notice}</p>}
      <input ref={importInputRef} type="file" accept=".gz,.json,.threebot-profile.json.gz" className="hidden" aria-label="Import backup file"
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          void handleImportFile(file);
        }} />
      {pane === "manage" || pane === "pick" ? <>
        {pane === "manage" && <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] text-muted">Each profile connects its Bots and rooms to a separate T3 Code environment.</p>
          <Pill variant="soft" className="shrink-0" disabled={checking} onClick={() => setCheckCount(count => count + 1)}>
            <RefreshCw size={13} /> {checking ? "Checking…" : "Check connections"}
          </Pill>
        </div>}
        <ul className={pane === "manage" ? "grid gap-3" : "grid gap-3 sm:grid-cols-2"}>
          {directory.entries.filter(profile => pane === "manage" || !profile.archived).map(profile => {
            const connection = connections[profile.id];
            const canOpenT3 = connection && ["connected", "unchecked", "token-required"].includes(connection.status);
            return <li key={profile.id} className="rounded-xl border border-line bg-card p-3">
              <div className="flex min-w-0 items-center gap-3">
                <ProfileIcon profile={profile} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-medium" title={profile.name}>{profile.name}</span>
                    {profile.managedT3 && <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">Managed T3</span>}
                    {profile.allowTailscale && <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">Tailscale</span>}
                  </div>
                  {profile.id === directory.current && <div className="text-xs text-muted">Current profile</div>}
                </div>
              </div>
              <T3Connection connection={connection} loading={checking} archived={profile.archived} />
              <div className="mt-3 flex flex-wrap items-center gap-2 text-[12.5px]">
                {profile.archived
                  ? <>
                    <Pill variant="soft" disabled={busy} onClick={() => void update(() => api.editProfile(profile.id, { archived: false }))}><RotateCcw size={13} /> Restore</Pill>
                    {pane === "manage" && profile.id !== "personal" && <Pill variant="danger" disabled={busy} onClick={() => openPane({ delete: profile })}><Trash2 size={13} /> Delete</Pill>}
                  </>
                  : <>
                    {profile.id === directory.current
                      ? pane === "pick" && <Pill variant="soft" onClick={close}>Continue</Pill>
                      : connection?.gateway === "unavailable" ? null : <a className="rounded-lg px-2 py-1.5 hover:bg-hover" href={profileDestination(profile)}>Switch</a>}
                    {pane === "manage" && canOpenT3 && <a className="inline-flex items-center gap-1 rounded-lg bg-pill-soft px-2 py-1.5 hover:bg-active" href={connection.url} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={13} /> Open T3 Code</a>}
                    {connection?.gateway !== "unavailable" &&
                      <a className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-hover" href={profileDestination(profile)} target="_blank" rel="noopener"><ArrowUpRight size={13} /> New tab</a>}
                    {pane === "manage" && profile.id !== "personal" && <Pill variant="soft" disabled={busy} onClick={() => void update(() => api.restartProfile(profile.id))}><RefreshCw size={13} /> Restart</Pill>}
                    {pane === "manage" && <a className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-hover" href={api.exportProfileUrl(profile.id)} download={`${profile.id}.threebot-profile.json.gz`}><Download size={13} /> Export backup</a>}
                    {pane === "manage" && <button type="button" className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-hover" disabled={busy}
                      onClick={() => { importTargetRef.current = profile; importInputRef.current?.click(); }}><Upload size={13} /> Import backup</button>}
                    {pane === "manage" && <button type="button" className="rounded-lg p-2 hover:bg-hover" aria-label={`Edit ${profile.name}`} onClick={() => openPane({ edit: profile })}><Pencil size={14} /></button>}
                    {pane === "manage" && profile.id !== "personal" && <button type="button" className="rounded-lg p-2 hover:bg-hover" aria-label={`Archive ${profile.name}`} onClick={() => openPane({ archive: profile })}><Archive size={14} /></button>}
                    {pane === "manage" && profile.id !== "personal" && !profile.managedT3 && connection?.status === "token-required" &&
                      <Pill variant="soft" onClick={() => openPane({ token: profile })}>Renew token</Pill>}
                  </>}
              </div>
            </li>;
          })}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={startup} onChange={event => setStartup(event.target.checked)} /> Show on startup</label>
          <Pill variant="soft" onClick={() => openPane("add")}><Plus size={15} /> Add profile</Pill>
        </div>
      </> : pane === "add" || "edit" in pane ? <ProfileForm key={pane === "add" ? "new" : pane.edit.id}
        profile={pane === "add" ? undefined : pane.edit}
        managedT3Available={pane === "add" ? Boolean(directory.managedT3Available) : false}
        busy={busy} onCancel={manage}
        onRenew={pane !== "add" && pane.edit.id !== "personal" && !pane.edit.managedT3 ? () => openPane({ token: pane.edit }) : undefined}
        onSave={form => void update(() => {
          if (pane === "add") {
            if (directory.managedT3Available && form.t3Mode === "managed") {
              return api.addProfile({
                name: form.name, color: form.color, avatar: form.avatar, managedT3: true,
                ...(form.allowTailscale ? { allowTailscale: true } : {}),
              });
            }
            return api.addProfile({
              name: form.name, color: form.color, avatar: form.avatar, t3Url: form.t3Url, token: form.token,
              ...(form.t3SecretsDir.trim() ? { t3SecretsDir: form.t3SecretsDir.trim() } : {}),
              ...(form.allowTailscale ? { allowTailscale: true } : {}),
            });
          }
          const patch: EditProfilePatch = { name: form.name, color: form.color, avatar: form.avatar };
          if (pane.edit.id !== "personal") {
            const prevPort = pane.edit.port ? String(pane.edit.port) : "";
            if (form.port.trim() !== prevPort && form.port.trim()) {
              const parsedPort = Number(form.port.trim());
              if (Number.isInteger(parsedPort) && parsedPort > 0) patch.port = parsedPort;
            }
            if (!pane.edit.managedT3) {
              if (form.t3Url.trim() !== (pane.edit.t3Url ?? "") && form.t3Url.trim()) patch.t3Url = form.t3Url.trim();
              if (form.t3SecretsDir.trim() !== (pane.edit.t3SecretsDir ?? "")) patch.t3SecretsDir = form.t3SecretsDir.trim();
              if (form.t3Token.trim()) patch.t3Token = form.t3Token.trim();
            }
            if (form.allowTailscale !== Boolean(pane.edit.allowTailscale)) {
              patch.allowTailscale = form.allowTailscale;
            }
          }
          return api.editProfile(pane.edit.id, patch);
        })}
      /> : "token" in pane ? <RenewTokenForm key={pane.token.id} profile={pane.token} busy={busy} onCancel={manage}
        onSave={t3Token => void update(() => api.editProfile(pane.token.id, { t3Token }))}
      /> : "delete" in pane ? <>
        <p className="text-[13px] leading-5 text-muted">Permanently delete {pane.delete.name}? This removes the profile, its Bots, rooms, settings, and Vault data. This cannot be undone.</p>
        <div className="flex justify-end gap-2">
          <Pill variant="soft" onClick={manage} disabled={busy}>Cancel</Pill>
          <Pill variant="danger" disabled={busy} onClick={() => void update(() => api.deleteProfile(pane.delete.id))}>{busy ? "Deleting…" : "Delete permanently"}</Pill>
        </div>
      </> : <>
        <p className="text-[13px] leading-5 text-muted">Archive {pane.archive.name} to remove it from the switcher and stop its Threebot gateway. Its data and T3 Code environment are kept so you can restore it later.</p>
        <div className="flex justify-end gap-2">
          <Pill variant="soft" onClick={manage} disabled={busy}>Cancel</Pill>
          <Pill variant="danger" disabled={busy} onClick={() => void update(() => api.editProfile(pane.archive.id, { archived: true }))}>{busy ? "Archiving…" : "Archive profile"}</Pill>
        </div>
      </>}
    </div>
  </Modal>;
}

type ProfileFormData = {
  name: string; color: ProfileColor; avatar: ProfileAvatar;
  t3Mode: "managed" | "existing"; t3Url: string; token: string; t3SecretsDir: string;
  port: string; t3Token: string; allowTailscale: boolean;
};
function ProfileForm({ profile, managedT3Available, busy, onSave, onCancel, onRenew }: {
  profile?: UserProfile; managedT3Available?: boolean; busy: boolean; onSave: (form: ProfileFormData) => void; onCancel: () => void; onRenew?: () => void;
}) {
  const [form, setForm] = useState<ProfileFormData>({
    name: profile?.name ?? "",
    color: profile?.color ?? "slate",
    avatar: profile?.avatar ?? "initials",
    t3Mode: managedT3Available ? "managed" : "existing",
    t3Url: profile?.t3Url ?? "",
    token: "",
    t3SecretsDir: profile?.t3SecretsDir ?? "",
    port: profile?.port ? String(profile.port) : "",
    t3Token: "",
    allowTailscale: Boolean(profile?.allowTailscale),
  });
  const set = <K extends keyof ProfileFormData>(key: K, value: ProfileFormData[K]) => setForm(current => ({ ...current, [key]: value }));
  const showExistingT3Fields = !profile && (!managedT3Available || form.t3Mode === "existing");
  return <form className="space-y-4" onSubmit={event => { event.preventDefault(); onSave(form); }}>
    <div className="flex items-center gap-3"><ProfileIcon profile={{ id: "", url: "", name: form.name || "New", color: form.color, avatar: form.avatar }} />
      <label className="grid flex-1 gap-1 text-[13px]">Profile name
        <input className="settings-input w-full" maxLength={40} required value={form.name} onChange={event => set("name", event.target.value)} disabled={busy} />
      </label>
    </div>
    {!profile && <p className="text-[13px] leading-5 text-muted">Each profile has its own Bots, rooms, settings and Vault, and connects to its own T3 Code environment.</p>}
    <fieldset disabled={busy}>
      <legend className="mb-2 text-[13px]">Profile color</legend>
      <div className="flex flex-wrap gap-2">
        {(Object.keys(palette) as ProfileColor[]).map(color => <label key={color} className="relative">
          <input type="radio" className="peer absolute inset-0 size-full cursor-pointer opacity-0" name="profile-color" aria-label={color} checked={form.color === color} onChange={() => set("color", color)} />
          <span className="grid size-8 cursor-pointer place-items-center rounded-full text-white peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent" style={{ backgroundColor: palette[color] }}>
            {form.color === color && <Check size={15} aria-hidden="true" />}
          </span>
        </label>)}
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend className="mb-2 text-[13px]">Profile avatar</legend>
      <div className="flex flex-wrap gap-2">
        {avatarChoices.map(([avatar, label]) => {
          const Icon = avatar === "initials" ? undefined : avatarIcons[avatar];
          return <label key={avatar} className="relative" title={label}>
            <input type="radio" className="peer absolute inset-0 size-full cursor-pointer opacity-0" name="profile-avatar" aria-label={label}
              checked={form.avatar === avatar} onChange={() => set("avatar", avatar)} />
            <span className="grid size-8 cursor-pointer place-items-center rounded-full border border-line bg-card text-[12px] peer-checked:border-accent peer-checked:text-accent peer-focus-visible:outline-2 peer-focus-visible:outline-accent">
              {Icon ? <Icon size={15} aria-hidden="true" /> : "Aa"}
            </span>
          </label>;
        })}
      </div>
    </fieldset>
    {!profile && managedT3Available && <fieldset disabled={busy} className="space-y-2 rounded-lg border border-line p-3">
      <legend className="px-1 text-[13px]">T3 Code environment</legend>
      <label className="flex cursor-pointer items-start gap-2 text-[13px]">
        <input type="radio" name="profile-t3-mode" value="managed" checked={form.t3Mode === "managed"} onChange={() => set("t3Mode", "managed")} className="mt-0.5" />
        <span>
          <span className="font-medium">Managed local T3 Code (automatic)</span>
          <span className="block text-[12px] text-muted">Threebot provisions and runs an isolated T3 Code environment for this profile automatically.</span>
        </span>
      </label>
      <label className="flex cursor-pointer items-start gap-2 text-[13px]">
        <input type="radio" name="profile-t3-mode" value="existing" checked={form.t3Mode === "existing"} onChange={() => set("t3Mode", "existing")} className="mt-0.5" />
        <span>
          <span className="font-medium">Connect an existing T3 Code environment</span>
          <span className="block text-[12px] text-muted">Provide your own T3 Code URL and access token.</span>
        </span>
      </label>
    </fieldset>}
    {showExistingT3Fields && <div className="space-y-3 rounded-lg border border-line p-3">
      <label className="grid gap-1 text-[13px]">T3 Code URL
        <input className="settings-input w-full" type="url" placeholder="http://127.0.0.1:4773" required value={form.t3Url} disabled={busy} onChange={event => set("t3Url", event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">T3 Code access token
        <input className="settings-input w-full" type="password" autoComplete="off" required value={form.token} disabled={busy} onChange={event => set("token", event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">T3 secrets directory (optional)
        <input className="settings-input w-full" type="text" placeholder="/path/to/.t3-extra/userdata/secrets/files" value={form.t3SecretsDir} disabled={busy} onChange={event => set("t3SecretsDir", event.target.value)} />
        <span className="text-[12px] text-muted">Only needed if Bots save logins with secret cards from this T3 environment.</span>
      </label>
      <details className="text-[12.5px] text-muted">
        <summary className="cursor-pointer">Set up a separate T3 environment</summary>
        <p className="mt-2">Choose an unused port and a new data directory. Start T3 Code in one terminal:</p>
        <pre className="mt-1 overflow-auto rounded-lg bg-card p-2">{'t3 serve --base-dir "$HOME/.t3-extra" --host 127.0.0.1 --port 4773 --no-browser'}</pre>
        <p className="mt-2">In a second terminal, issue the token using the same directory:</p>
        <pre className="mt-1 overflow-auto rounded-lg bg-card p-2">{'t3 auth session issue --base-dir "$HOME/.t3-extra" --ttl 365d --token-only'}</pre>
      </details>
    </div>}
    {profile && profile.id !== "personal" && <div className="space-y-3 rounded-lg border border-line p-3">
      <label className="grid gap-1 text-[13px]">Profile port
        <input className="settings-input w-full" type="number" min={1024} max={65535} placeholder="3781" value={form.port} disabled={busy} onChange={event => set("port", event.target.value)} />
      </label>
      {!profile.managedT3 && <>
        <label className="grid gap-1 text-[13px]">T3 Code URL
          <input className="settings-input w-full" type="url" placeholder="http://127.0.0.1:4773" value={form.t3Url} disabled={busy} onChange={event => set("t3Url", event.target.value)} />
        </label>
        <label className="grid gap-1 text-[13px]">T3 secrets directory (optional)
          <input className="settings-input w-full" type="text" placeholder="/path/to/.t3-extra/userdata/secrets/files" value={form.t3SecretsDir} disabled={busy} onChange={event => set("t3SecretsDir", event.target.value)} />
        </label>
        <label className="grid gap-1 text-[13px]">New T3 Code access token (optional)
          <input className="settings-input w-full" type="password" autoComplete="off" value={form.t3Token} disabled={busy} onChange={event => set("t3Token", event.target.value)} />
        </label>
      </>}
    </div>}
    {(!profile || profile.id !== "personal") && (
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={form.allowTailscale} disabled={busy} onChange={event => set("allowTailscale", event.target.checked)} />
        Allow Tailscale remote access
      </label>
    )}
    <div className="flex flex-wrap justify-end gap-2">
      {onRenew && <Pill variant="ghost" className="mr-auto" onClick={onRenew} disabled={busy}>Renew T3 Code token</Pill>}
      <Pill variant="soft" onClick={onCancel} disabled={busy}>Cancel</Pill>
      <Pill type="submit" disabled={busy || !form.name.trim()}>{busy ? "Saving…" : profile ? "Save" : "Add profile"}</Pill>
    </div>
  </form>;
}

function RenewTokenForm({ profile, busy, onSave, onCancel }: { profile: UserProfile; busy: boolean; onSave: (token: string) => void; onCancel: () => void }) {
  const [token, setToken] = useState("");
  return <form className="space-y-4" onSubmit={event => { event.preventDefault(); onSave(token); }}>
    <p className="text-[13px] leading-5 text-muted">Use a new token from the T3 Code environment already connected to {profile.name}. Saving restarts this profile’s gateway and keeps its Bots, rooms and project history.</p>
    <label className="grid gap-1 text-[13px]">New T3 Code access token
      <input className="settings-input w-full" type="password" autoComplete="off" required value={token} disabled={busy}
        onChange={event => setToken(event.target.value)} />
    </label>
    <div className="flex justify-end gap-2">
      <Pill variant="soft" onClick={onCancel} disabled={busy}>Cancel</Pill>
      <Pill type="submit" disabled={busy || !token.trim()}>{busy ? "Checking token…" : "Reconnect profile"}</Pill>
    </div>
  </form>;
}
