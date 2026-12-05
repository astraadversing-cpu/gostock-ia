"use client";

import { useActionState, useState, useTransition } from "react";
import { Camera } from "lucide-react";
import { changeOwnPassword, updateName, uploadAvatar, type FormState } from "./actions";

function Msg({ s }: { s: FormState }) {
  if (s.error) return <p className="msg-error mt-2">{s.error}</p>;
  if (s.ok) return <p className="text-[13px] text-[#1fd17a] mt-2">{s.ok}</p>;
  return null;
}

/**
 * Phone photos are often 3–10 MB (above the ~4.5 MB request limit of the server) and sometimes HEIC.
 * The browser decodes the image and sends a 512 px JPEG (~50–150 KB) instead.
 */
async function shrinkImage(file: File, max = 512): Promise<File> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas");
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.88));
    if (!blob) throw new Error("encode");
    return new File([blob], "avatar.jpg", { type: "image/jpeg" });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function AvatarForm({ avatarUrl, initials }: { avatarUrl: string | null; initials: string }) {
  const [state, setState] = useState<FormState>({});
  const [pending, startTransition] = useTransition();
  const [preview, setPreview] = useState<string | null>(null);
  const src = preview ?? avatarUrl;

  const onPick = async (f: File | undefined) => {
    if (!f) return;
    setState({});
    let small: File;
    try {
      small = await shrinkImage(f);
    } catch {
      setState({ error: "Não consegui abrir esta imagem. Tente outra foto (JPG ou PNG)." });
      return;
    }
    setPreview(URL.createObjectURL(small));
    const fd = new FormData();
    fd.set("avatar", small);
    startTransition(async () => {
      try {
        setState(await uploadAvatar({}, fd));
      } catch {
        setState({ error: "Falha no envio. Verifique a conexão e tente de novo." });
      }
    });
  };

  return (
    <div className="flex items-center gap-4">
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
          accept="image/*"
          className="sr-only"
          disabled={pending}
          onChange={(e) => {
            void onPick(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </label>
      <div>
        <p className="text-[13px]">{pending ? "Enviando…" : "Toque na foto para trocar"}</p>
        <p className="text-[12px] text-muted">Qualquer foto do celular. Reduzida automaticamente e guardada em armazenamento privado.</p>
        <Msg s={state} />
      </div>
    </div>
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
