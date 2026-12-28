// Stand-ins for the machine, its account and its server. Every code asked for is counted.
import * as DateTime from "effect/DateTime";

export const ENVIRONMENT = "studio-host";
export const MACHINE = "Studio";
export const ADDRESS = "https://studio-host.example-net.ts.net/";
export const LAN_ADDRESS = "http://192.168.1.20:3773/";

declare global {
  interface Window {
    codesMade: number;
  }
}
window.codesMade = 0;

export const useEnvironment = () => ({ label: MACHINE });
export const usePrimaryEnvironmentId = () => ENVIRONMENT;
export const useMachineNickname = () => MACHINE;
export const hasCloudPublicConfig = () => true;
export const PhoneDevicesSettings = () => null;
export const readPrimaryEnvironmentTarget = () => ({
  target: { httpBaseUrl: "http://127.0.0.1:3773/" },
});
export async function createServerPairingCredential() {
  window.codesMade += 1;
  return {
    id: `code-${window.codesMade}`,
    credential: "EXAMPLE12345",
    expiresAt: DateTime.makeUnsafe(Date.now() + 5 * 60_000),
  };
}
