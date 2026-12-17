import type { AuthProfile, Device } from "../types";

export const CONTAINERLAB_FOLDER = "Containerlab";

export function findSavedContainerlabDevice(
  devices: readonly Device[],
  profiles: readonly AuthProfile[],
  target: { host: string; jumpHost: string; name: string; username: string; password: string },
): Device | undefined {
  const usingPassword = target.password.length > 0;

  const matches = devices.filter((device) => {
    if (
      device.kind !== "ssh" ||
      device.folder !== CONTAINERLAB_FOLDER ||
      device.host !== target.host ||
      (device.port ?? 22) !== 22 ||
      device.jump_host !== target.jumpHost ||
      device.name !== target.name
    ) return false;
    const profile = profiles.find((candidate) => candidate.id === device.auth_profile_id);
    if (profile?.username !== target.username || profile.key_path?.trim()) return false;
    // Blank means use the agent. A saved password would override that choice.
    if (!usingPassword && profile.has_password) return false;
    return !devices.some((other) => other.id !== device.id && other.auth_profile_id === profile.id);
  });
  return matches.length === 1 ? matches[0] : undefined;
}
