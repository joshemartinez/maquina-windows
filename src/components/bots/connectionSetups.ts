import synologyChatIcon from "../../assets/connections/synology-chat.png";
import feishuIcon from "../../assets/connections/feishu.svg";
import googleChatIcon from "../../assets/connections/google-chat.svg";
import nostrIcon from "../../assets/connections/nostr.svg";
import twitchIcon from "../../assets/connections/twitch.svg";
import ircIcon from "../../assets/connections/irc.svg";
import discordIcon from "../../assets/connections/discord.svg";
import slackIcon from "../../assets/connections/slack.svg";
import matrixIcon from "../../assets/connections/matrix.svg";
import mattermostIcon from "../../assets/connections/mattermost.svg";
import nextcloudIcon from "../../assets/connections/nextcloud-talk.svg";
import signalIcon from "../../assets/connections/signal.svg";
import imessageIcon from "../../assets/connections/imessage.svg";
import wechatIcon from "../../assets/connections/wechat.svg";
import clickclackIcon from "../../assets/connections/clickclack.svg";
import zaloIcon from "../../assets/connections/zalo.svg";
import whatsappIcon from "../../assets/connections/whatsapp.svg";
import lineIcon from "../../assets/connections/line.svg";
import smsIcon from "../../assets/connections/sms.svg";

export type Platform = "discord" | "slack" | "matrix" | "mattermost" | "nextcloud-talk" | "signal" | "imessage" | "wechat" | "clickclack" | "zalo" | "whatsapp" | "line" | "sms" | "irc" | "twitch" | "nostr" | "google-chat" | "feishu" | "synology-chat";
export interface ConnectionSetup {
  title: string; icon: string; steps: string[]; token: string; idHint: string; idPlaceholder: string;
  endpoint?: string; defaultEndpoint?: string; account?: boolean; accountLabel?: string; accountHint?: string;
  credentialOptional?: boolean; note?: string; transportHint?: string;
  secretFields?: { key:string; label:string; multiline?:boolean }[];
  optionFields?: { key:string; label:string; placeholder:string; required?:boolean }[];
}
export const CONNECTION_SETUPS: Record<Platform, ConnectionSetup> = {
  discord: {
    title: "Discord",
    icon: discordIcon,
    steps: [
      "En discord.com/developers crea una aplicación y, en «Bot», pulsa «Reset Token» y cópialo.",
      "Invita el bot a un servidor donde estés tú (OAuth2 → URL Generator → bot), para poder escribiros por mensaje directo.",
      "Pega el token, guarda y añade tu ID de usuario abajo.",
    ],
    token: "Token del bot",
    idHint: "Discord → Ajustes → Avanzado → Modo desarrollador; luego clic derecho en tu nombre → «Copiar ID de usuario»",
    idPlaceholder: "123456789012345678",
  },
  slack: {
    title: "Slack",
    icon: slackIcon,
    steps: [
      "En api.slack.com/apps crea una app. En «OAuth & Permissions» añade los permisos de bot chat:write, im:history, im:read, im:write, users:read, files:read y files:write.",
      "Instálala en tu espacio de trabajo y copia el «Bot User OAuth Token» (xoxb-…).",
      "Pega el token, guarda y añade tu ID de miembro abajo.",
    ],
    token: "Token del bot (xoxb-…)",
    idHint: "Slack → tu perfil → ⋮ → «Copiar ID de miembro»",
    idPlaceholder: "U01ABCDEF2",
  },
  matrix: {
    title: "Matrix", icon: matrixIcon, endpoint: "https://matrix.example.org",
    steps: ["Crea una cuenta de Matrix para tu bot en tu servidor.", "Obtén un token de acceso de esa cuenta y copia la URL de su servidor.", "Guarda la conexión y añade tu ID completo. Acepta la invitación a la sala desde tu cliente de Matrix."],
    token: "Token de acceso", idHint: "El ID completo incluye el servidor: @usuario:servidor", idPlaceholder: "@ana:matrix.example.org",
    note: "Esta conexión admite texto y archivos en salas sin cifrado. El cifrado de extremo a extremo todavía no está disponible.",
  },
  mattermost: {
    title: "Mattermost", icon: mattermostIcon, endpoint: "https://chat.example.org",
    steps: ["Crea una cuenta de bot en la consola de integraciones de tu servidor Mattermost.", "Genera su token de acceso y copia la URL del servidor.", "Guarda la conexión y añade el ID de la persona que podrá escribirle por mensaje directo."],
    token: "Token de acceso del bot", idHint: "Copia el ID de usuario de 26 caracteres desde el perfil de Mattermost.", idPlaceholder: "abcdefghijklmnopqrstuvwxyz",
  },
  "nextcloud-talk": {
    title: "Nextcloud Talk", icon: nextcloudIcon, endpoint: "https://cloud.example.org", account: true,
    steps: ["Crea una cuenta de Nextcloud para el bot y activa Talk.", "En los ajustes de seguridad de esa cuenta, genera una contraseña de aplicación.", "Introduce el servidor, la cuenta y esa contraseña. Guarda y añade tu nombre de usuario de Nextcloud."],
    token: "Contraseña de aplicación", idHint: "Usa tu nombre de usuario de Nextcloud, no el nombre que se muestra en el perfil.", idPlaceholder: "ana",
    note: "Esta conexión admite mensajes de texto. Comparte los archivos directamente desde Nextcloud.",
  },
  signal: {
    title:"Signal",icon:signalIcon,endpoint:"http://127.0.0.1:8080",account:true,accountLabel:"Número de Signal",accountHint:"El número registrado en el servicio, con prefijo internacional.",credentialOptional:true,
    token:"Token del servicio (opcional)",idHint:"Número de la persona autorizada en formato internacional.",idPlaceholder:"+34612345678",
    steps:["Vincula o registra la cuenta del bot en signal-cli-rest-api.","Inicia ese servicio en modo normal o native y copia su URL. Desactiva la recepción automática y otros clientes que consuman su bandeja.","Introduce el número registrado, guarda y añade los números de las personas autorizadas."],
    transportHint:"Maquina se conecta a tu servicio Signal. Ese servicio y Maquina deben estar abiertos para recibir mensajes.",
    note:"Requiere signal-cli-rest-api como servicio auxiliar. El token es opcional si tu servicio local no utiliza autenticación. Admite mensajes y archivos compatibles con el servicio.",
  },
  imessage: {
    title:"iMessage",icon:imessageIcon,endpoint:"http://192.168.1.20:1234",token:"Contraseña de BlueBubbles",
    idHint:"El teléfono internacional o el correo de iMessage de la persona autorizada.",idPlaceholder:"ana@example.org",
    steps:["En un Mac, inicia sesión en Mensajes y configura BlueBubbles con acceso completo al disco y permiso de Automatización.","Copia la URL y la contraseña de ese servidor. El Mac debe ser accesible desde este ordenador.","Guarda la conexión y añade el teléfono o correo de la persona autorizada."],
    transportHint:"iMessage necesita un Mac con Mensajes y BlueBubbles abiertos. Maquina se conecta a ese Mac desde este ordenador.",
    note:"Admite mensajes de texto individuales de iMessage. Los archivos y los grupos todavía no están disponibles. Al crear una conversación nueva se envía el mensaje de vinculación.",
  },
  wechat: {
    title:"WeChat",icon:wechatIcon,endpoint:"https://ilinkai.weixin.qq.com",defaultEndpoint:"https://ilinkai.weixin.qq.com",account:true,accountLabel:"ID del bot de WeChat",
    token:"Token de WeChat",idHint:"El ID de usuario se completa al confirmar el QR; después pulsa Añadir para autorizarlo.",idPlaceholder:"ID de usuario de WeChat",
    steps:["Solicita un código QR y escanéalo con la cuenta de WeChat que quieras vincular.","Confirma el inicio de sesión en el móvil. Maquina completará los datos de la conexión.","Elige el bot que responde, guarda y añade la persona autorizada."],
    note:"Conexión directa mediante la API iLink de Tencent. Admite texto y transcripciones de voz disponibles en los mensajes. Los archivos cifrados todavía no están disponibles.",
  },
  clickclack: {
    title:"ClickClack",icon:clickclackIcon,endpoint:"https://app.clickclack.chat",account:true,accountLabel:"ID del espacio de trabajo",accountHint:"El ID de ClickClack que empieza por wsp_.",token:"Token del bot (ccb_…)",
    idHint:"Copia el ID de usuario de ClickClack que empieza por usr_.",idPlaceholder:"usr_…",
    steps:["Crea un bot en tu espacio de trabajo de ClickClack y genera su token.","Concede los permisos profile:read, workspaces:read, dms:read y dms:write.","Introduce el servidor y el ID del espacio de trabajo, guarda y añade tu ID de usuario."],
    note:"Admite mensajes de texto en conversaciones individuales. Los archivos y los hilos secundarios todavía no están disponibles.",
  },
  zalo: {
    title:"Zalo",icon:zaloIcon,endpoint:"https://bot-api.zaloplatforms.com",defaultEndpoint:"https://bot-api.zaloplatforms.com",token:"Token del bot de Zalo",
    idHint:"El ID de usuario de Zalo que enviará mensajes al bot.",idPlaceholder:"ID de usuario de Zalo",
    steps:["Crea un bot en la plataforma de bots de Zalo y copia su token.","El bot debe usar recepción por consultas. Si tiene un webhook configurado, retíralo desde Zalo antes de conectar.","Guarda el token y añade el ID de cada persona autorizada."],
    note:"Admite mensajes individuales de texto con la API de Zalo Bot. Las cuentas personales y Zalo ClawBot son integraciones distintas.",
  },
  whatsapp: {
    title:"WhatsApp",icon:whatsappIcon,endpoint:"https://graph.facebook.com/v24.0",defaultEndpoint:"https://graph.facebook.com/v24.0",account:true,accountLabel:"ID del número de WhatsApp",token:"Credenciales de Meta",
    secretFields:[{key:"accessToken",label:"Token de acceso de Meta"},{key:"appSecret",label:"Secreto de la aplicación de Meta"},{key:"verifyToken",label:"Token de verificación del webhook"}],
    idHint:"Número de la persona autorizada, con prefijo internacional y sin el signo +.",idPlaceholder:"34612345678",
    steps:["Configura WhatsApp Business Platform en Meta y registra el número del bot.","Introduce el ID del número y las credenciales. Guarda para iniciar el receptor local.","Dirige un webhook HTTPS al receptor de Maquina, suscribe los eventos de mensajes y añade los números autorizados."],
    transportHint:"Esta conexión usa WhatsApp Business Cloud API. Necesita un webhook HTTPS dirigido al receptor de Maquina y que la aplicación permanezca abierta.",
    note:"Admite texto. La persona debe iniciar la conversación; Meta aplica su ventana de atención y sus tarifas. El estado se confirma cuando Meta verifica el webhook.",
  },
  line: {
    title:"LINE",icon:lineIcon,endpoint:"https://api.line.me",defaultEndpoint:"https://api.line.me",token:"Credenciales de LINE",
    secretFields:[{key:"accessToken",label:"Token de acceso del canal"},{key:"channelSecret",label:"Secreto del canal"}],
    idHint:"El ID de usuario de LINE empieza por U. La persona debe añadir la cuenta oficial.",idPlaceholder:"U0123456789abcdef0123456789abcdef",
    steps:["Crea una cuenta oficial de LINE y habilita Messaging API.","Introduce el token de acceso y el secreto del canal. Guarda para iniciar el receptor.","Configura su webhook HTTPS hacia Maquina, pulsa Verify en LINE y añade los IDs autorizados."],
    transportHint:"LINE necesita un webhook HTTPS dirigido al receptor local y Maquina abierta para responder.",
    note:"Admite mensajes individuales de texto. El estado se confirma tras la verificación firmada del webhook.",
  },
  sms: {
    title:"SMS",icon:smsIcon,endpoint:"https://api.twilio.com",defaultEndpoint:"https://api.twilio.com",account:true,accountLabel:"Account SID de Twilio",token:"Credenciales de Twilio",
    secretFields:[{key:"authToken",label:"Auth Token de Twilio"}],
    optionFields:[{key:"fromNumber",label:"Número de Twilio",placeholder:"+14155551234",required:true},{key:"publicUrl",label:"URL pública exacta del webhook",placeholder:"https://tu-dominio.example/connections/sms",required:true}],
    idHint:"Número internacional de la persona autorizada, incluido el signo +.",idPlaceholder:"+34612345678",
    steps:["En Twilio, utiliza un número con capacidad para enviar y recibir SMS.","Introduce el Account SID, el Auth Token, el número y la URL HTTPS pública del webhook. Guarda.","En la configuración del número de Twilio, dirige los mensajes entrantes a esa URL y añade los números autorizados."],
    transportHint:"Los SMS se envían mediante tu cuenta de Twilio. Necesita un webhook HTTPS hacia Maquina y se aplican las tarifas del proveedor.",
    note:"Admite texto. La URL pública debe coincidir exactamente con la configurada en Twilio para verificar la firma. El estado se confirma con el primer SMS entrante válido.",
  },
  irc: {
    title:"IRC",icon:ircIcon,endpoint:"ircs://irc.example.org:6697",account:true,accountLabel:"Apodo del bot",credentialOptional:true,token:"Contraseña del servidor (opcional)",
    idHint:"Apodo IRC de la persona autorizada.",idPlaceholder:"ana",
    steps:["Elige un servidor IRC con TLS y un apodo disponible para el bot.","Introduce la URL ircs:// y, si el servidor la exige, su contraseña PASS.","Guarda y añade los apodos autorizados para mensajes privados."],
    note:"Mensajes privados de texto. No admite SASL. IRC no conserva historial: los mensajes enviados durante una desconexión no se recuperan.",
  },
  twitch: {
    title:"Twitch",icon:twitchIcon,endpoint:"ircs://irc.chat.twitch.tv:6697",defaultEndpoint:"ircs://irc.chat.twitch.tv:6697",account:true,accountLabel:"Usuario del bot de Twitch",token:"Token OAuth de Twitch",
    optionFields:[{key:"channel",label:"Canal público de Twitch",placeholder:"canal",required:true}],idHint:"Login de Twitch de la persona autorizada, en minúsculas.",idPlaceholder:"ana",
    steps:["Obtén un token OAuth para la cuenta del bot con chat:read y chat:edit.","Introduce el usuario del bot y el canal público donde responderá.","Guarda y añade los usuarios autorizados del canal."],
    transportHint:"El bot lee y responde en el chat público del canal de Twitch configurado. Las respuestas se publican con una mención a la persona autorizada.",
    note:"Texto público, sin mensajes privados ni recuperación del historial durante desconexiones.",
  },
  nostr: {
    title:"Nostr",icon:nostrIcon,endpoint:"wss://relay.example.org",token:"Clave privada del bot (nsec o hexadecimal)",idHint:"Clave pública npub o hexadecimal de la persona autorizada.",idPlaceholder:"npub1…",
    steps:["Crea una identidad Nostr para el bot y elige un relay que admita mensajes privados.","Introduce la URL wss:// del relay y la clave privada de esa identidad.","Guarda y añade las claves públicas autorizadas."],
    note:"Mensajes privados cifrados NIP-04 de texto. No admite NIP-17 ni archivos. La clave privada se guarda en el almacén de credenciales del sistema.",
  },
  "google-chat": {
    title:"Google Chat",icon:googleChatIcon,endpoint:"https://chat.googleapis.com",defaultEndpoint:"https://chat.googleapis.com",token:"Cuenta de servicio de Google",
    secretFields:[{key:"clientEmail",label:"Correo de la cuenta de servicio"},{key:"privateKey",label:"Clave privada PEM",multiline:true}],
    optionFields:[{key:"publicUrl",label:"URL pública exacta del webhook",placeholder:"https://tu-dominio.example/connections/google-chat",required:true}],
    idHint:"ID users/número de la persona. Debe escribir primero a la aplicación de Chat.",idPlaceholder:"users/123456789",
    steps:["Habilita Google Chat API y configura una aplicación independiente con una cuenta de servicio y el permiso chat.bot.","Configura el endpoint HTTP de la aplicación y selecciona Authentication Audience = HTTP endpoint URL.","Introduce las credenciales y la URL HTTPS exacta, guarda y añade los IDs autorizados de conversaciones existentes."],
    transportHint:"Google Chat necesita un webhook HTTPS hacia Maquina. La cuenta de servicio autentica las respuestas y Maquina verifica los eventos firmados por Google.",
    note:"Admite conversaciones individuales existentes y texto. Los complementos de Workspace y la autenticación por número de proyecto no están disponibles.",
  },
  feishu: {
    title:"Feishu / Lark",icon:feishuIcon,endpoint:"https://open.feishu.cn",defaultEndpoint:"https://open.feishu.cn",account:true,accountLabel:"App ID",token:"Credenciales de Feishu / Lark",
    secretFields:[{key:"appSecret",label:"App Secret"},{key:"verificationToken",label:"Verification Token"}],idHint:"Open ID de la persona autorizada, que empieza por ou_.",idPlaceholder:"ou_…",
    steps:["Crea, publica e instala una aplicación con los permisos im:message.p2p_msg:readonly e im:message:send_as_bot.","Suscribe im.message.receive_v1 por webhook y desactiva el cifrado de eventos para esta conexión.","Introduce las credenciales y el servidor de Feishu o https://open.larksuite.com para Lark. Guarda y configura el webhook HTTPS."],
    transportHint:"Feishu o Lark entrega sus eventos a un webhook HTTPS dirigido al receptor de Maquina.",
    note:"Mensajes individuales de texto. Esta conexión verifica el token de eventos; los eventos cifrados todavía no están disponibles.",
  },
  "synology-chat": {
    title:"Synology Chat",icon:synologyChatIcon,endpoint:"https://nas.example.org",token:"Credenciales del bot de Synology",
    secretFields:[{key:"token",label:"Token de ChatBot"},{key:"outgoingToken",label:"Token de eventos salientes"}],idHint:"ID numérico del usuario de Synology Chat.",idPlaceholder:"12",
    steps:["En Synology Chat, crea una integración de ChatBot con acceso a los usuarios autorizados.","Introduce la URL HTTPS del NAS, el token del bot y el token para verificar sus eventos salientes.","Guarda y dirige la URL saliente del bot a un webhook HTTPS de Maquina. Añade los IDs de usuario."],
    transportHint:"Synology Chat necesita acceso al NAS y un webhook desde su ChatBot hacia el receptor de Maquina.",
    note:"Mensajes individuales de texto. Usa una integración ChatBot, no un webhook de canal.",
  },
};

