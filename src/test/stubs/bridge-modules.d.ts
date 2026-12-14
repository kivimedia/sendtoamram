// The site's type check reaches the WhatsApp sender only through its test; the
// sender installs these libraries in its own folder.
declare module "@whiskeysockets/baileys" {
  export type WASocket = any;
  export type BaileysEventMap = any;
  export const makeWASocket: any;
  export const useMultiFileAuthState: any;
  export const fetchLatestBaileysVersion: any;
  export const DisconnectReason: any;
}
declare module "@hapi/boom" {
  export type Boom = any;
}
