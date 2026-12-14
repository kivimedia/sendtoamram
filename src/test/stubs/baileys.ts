// Stand-in for the WhatsApp library, which only the sender folder installs. Tests
// replace it with vi.mock; this file only lets the import resolve in the site's tests.
export const DisconnectReason = {};
export const makeWASocket = () => {
  throw new Error("baileys stub: mock it in the test");
};
export const useMultiFileAuthState = async () => ({});
export const fetchLatestBaileysVersion = async () => ({});
