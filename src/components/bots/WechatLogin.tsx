import React, { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { invoke } from "@tauri-apps/api/core";
import { Loader2, QrCode } from "lucide-react";
import { Field, TextInput } from "../ui/kit";

interface Credentials { token:string; account:string; endpoint:string; user:string }
export function WechatLogin({ onCredentials }:{ onCredentials:(credentials:Credentials)=>void }) {
  const [session,setSession]=useState<{qrcode:string;endpoint:string}|null>(null);
  const [image,setImage]=useState("");
  const [phase,setPhase]=useState("");
  const [pin,setPin]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const callback=useRef(onCredentials);callback.current=onCredentials;
  const pinRef=useRef(pin);pinRef.current=pin;
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const begin=async()=>{
    setBusy(true);setError("");setSession(null);setImage("");setPin("");
    try {
      const response=await invoke<Record<string,unknown>>("team_dm_login_start",{platform:"wechat"});
      if(typeof response.qrcode!=="string" || typeof response.qrcode_img_content!=="string") throw new Error("WeChat no devolvió un QR válido.");
      const image=await QRCode.toDataURL(response.qrcode_img_content,{width:200,margin:2});
      if(!mounted.current)return;
      setImage(image);setPhase("Escanea el QR y confirma en WeChat.");
      setSession({qrcode:response.qrcode,endpoint:"https://ilinkai.weixin.qq.com"});
    } catch(error) {if(mounted.current)setError(String(error).replace(/^Error:\s*/,""));}
    finally {if(mounted.current)setBusy(false);}
  };
  useEffect(()=>{
    if(!session)return;
    let cancelled=false;let timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{
      try {
        const response=await invoke<Record<string,unknown>>("team_dm_login_poll",{platform:"wechat",qrcode:session.qrcode,endpoint:session.endpoint,pin:pinRef.current || null});
        if(cancelled)return;
        if(response.status==="confirmed") {
          if(typeof response.bot_token!=="string" || typeof response.ilink_bot_id!=="string" || typeof response.baseurl!=="string") throw new Error("WeChat confirmó el QR sin los datos de la cuenta.");
          callback.current({token:response.bot_token,account:response.ilink_bot_id,endpoint:response.baseurl,user:typeof response.ilink_user_id==="string"?response.ilink_user_id:""});
          setPhase("Cuenta vinculada. Elige el bot que responde y guarda la conexión.");setImage("");setSession(null);return;
        }
        if(response.status==="expired") {setError("El QR ha caducado. Solicita uno nuevo.");setSession(null);setImage("");return;}
        if(response.status==="scaned" || response.status==="scanned")setPhase("QR escaneado. Confirma el acceso en WeChat.");
        setError("");
      } catch(error) {if(!cancelled)setError(String(error).replace(/^Error:\s*/,""));}
      if(!cancelled)timer=setTimeout(poll,2500);
    };
    timer=setTimeout(poll,1000);
    return()=>{cancelled=true;clearTimeout(timer);};
  },[session]);
  return <div className="space-y-3 rounded-xl border border-neutral-800 p-3">
    <button type="button" onClick={()=>void begin()} disabled={busy} className="btn-soft inline-flex h-8 items-center gap-2 rounded-full px-3 text-xs disabled:opacity-50">
      {busy?<Loader2 className="h-3.5 w-3.5 animate-spin"/>:<QrCode className="h-3.5 w-3.5"/>}{session?"Renovar código QR":"Vincular con WeChat"}
    </button>
    {image && <img src={image} alt="Código QR para vincular WeChat" width={200} height={200} className="mx-auto rounded-lg"/>}
    {phase && <p role="status" className="text-xs text-neutral-400">{phase}</p>}
    {session && <Field label="Código de verificación (si WeChat lo solicita)"><TextInput value={pin} onChange={event=>setPin(event.target.value.replace(/\D/g,"").slice(0,16))} inputMode="numeric" autoComplete="one-time-code" aria-label="Código de verificación de WeChat"/></Field>}
    {error && <p role="alert" className="break-words text-xs text-red-400">{error}</p>}
  </div>;
}
