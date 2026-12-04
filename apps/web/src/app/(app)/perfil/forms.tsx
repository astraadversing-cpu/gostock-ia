"use client";

import { useActionState, useRef, useState } from "react";
import { Camera } from "lucide-react";
import { changeOwnPassword, updateName, uploadAvatar, type FormState } from "./actions";

function Msg({ s }: { s: FormState }) {
  if (s.error) return <p className="msg-error mt-2">{s.error}</p>;
  if (s.ok) return <p className="text-[13px] text-[#1fd17a] mt-2">{s.ok}</p>;
  return null;
}

export function AvatarForm({ avatarUrl, initials }: { avatarUrl: string | null; initials: string }) {
  const [state, action, pending] = useActionState<FormState, FormData>(uploadAvatar, {});
  const [preview, setPreview] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const src = preview ?? avatarUrl;
  return (
    <form ref={formRef} action={action} className="flex items-center gap-4">
      <label className="relative h-20 w-20 rounded-full overflow-hidden border border-line bg-graphite-2 grid place-items-center cursor-pointer group">
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={src} alt="Foto de perfil" className="h-full w-full object-cover" />
        ) : (
          <span className="text-[20px] font-semibold">{initials}</span>
        )}
        <span className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 grid place-items-center transition-opacity">
          <Camera size={18} />
        </span>
        <input
          type="file"
          name="avatar"
          accept="image/jpeg,image/png,image/webp"
          className="sr-only"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            setPreview(URL.createObjectURL(f));
            formRef.current?.requestSubmit();
          }}
        />
      </label>
      <div>
        <p className="text-[13px]">{pending ? "Enviando…" : "Toque na foto para trocar"}</p>
        <p className="text-[12px] text-muted">JPG, PNG ou WEBP até 5 MB. Guardada em armazenamento privado.</p>
        <Msg s={state} />
      </div>
    </form>
  );
}

export function NameForm({ current }: { current: string }) {
  const [state, action, pending] = useActionState<FormState, FormData>(updateName, {});
  return (
    <form action={action} className="space-y-3">
      <label className="field">
        <span>Nome exibido</span>
        <input name="display_name" defaultValue={current} maxLength={60} required />
      </label>
      <button className="btn-primary w-full" disabled={pending}>{pending ? "Salvando…" : "Salvar nome"}</button>
      <Msg s={state} />
    </form>
  );
}

export function PasswordForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(changeOwnPassword, {});
  return (
    <form action={action} className="space-y-3">
      <label className="field">
        <span>Nova senha</span>
        <input name="password" type="password" autoComplete="new-password" minLength={12} required />
      </label>
      <label className="field">
        <span>Repita a nova senha</span>
        <input name="confirm" type="password" autoComplete="new-password" minLength={12} required />
      </label>
      <button className="btn-primary w-full" disabled={pending}>{pending ? "Salvando…" : "Alterar senha"}</button>
      <Msg s={state} />
    </form>
  );
}
