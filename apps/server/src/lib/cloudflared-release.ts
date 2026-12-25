import { config } from "../config.js";

export type CloudflaredAsset = { url: string; apiUrl: string; sha256: string };
export type CloudflaredRelease = { version: string; assets: Record<string, CloudflaredAsset> };

// The files the upgrade scripts can pick from, one per system they support.
const ASSET_NAMES = [
  "cloudflared-windows-amd64.exe",
  "cloudflared-windows-386.exe",
  "cloudflared-linux-amd64",
  "cloudflared-linux-arm64",
  "cloudflared-darwin-amd64.tgz",
  "cloudflared-darwin-arm64.tgz"
];

export const CLOUDFLARED_VERSION_PATTERN = /^\d{4}\.\d{1,2}\.\d{1,3}$/;

export class CloudflaredReleaseError extends Error {}

const releases = new Map<string, CloudflaredRelease>();

/** Turns `cloudflared version 2026.7.2 (built ...)` into `2026.7.2`. */
export function cloudflaredVersionNumber(reported: string | null | undefined): string | null {
  return /\d{4}\.\d{1,2}\.\d{1,3}/.exec(reported ?? "")?.[0] ?? null;
}

export function compareCloudflaredVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/**
 * Looks a release up on GitHub, together with the checksums GitHub computed
 * for its files, so a machine can verify what it downloaded against a value
 * that did not travel with the download.
 */
export async function resolveCloudflaredRelease(requested: string | undefined): Promise<CloudflaredRelease> {
  const version = requested ?? config.CLOUDFLARED_VERSION;
  const known = releases.get(version);
  if (known) return known;
  let response: Response;
  try {
    response = await fetch(
      `https://api.github.com/repos/cloudflare/cloudflared/releases/${version === "latest" ? "latest" : `tags/${version}`}`,
      { headers: { Accept: "application/vnd.github+json", "User-Agent": "cfman" }, signal: AbortSignal.timeout(15_000) }
    );
  } catch {
    throw new CloudflaredReleaseError("GitHub could not be reached to look up the cloudflared release");
  }
  if (response.status === 404) throw new CloudflaredReleaseError(`cloudflared ${version} is not a published release`);
  if (!response.ok) throw new CloudflaredReleaseError(`GitHub returned HTTP ${response.status} while looking up cloudflared ${version}`);
  const payload = await response.json() as {
    tag_name: string;
    assets?: Array<{ name: string; url: string; browser_download_url: string; digest?: string | null }>;
  };
  if (!CLOUDFLARED_VERSION_PATTERN.test(payload.tag_name)) throw new CloudflaredReleaseError("GitHub returned an unexpected cloudflared version");
  const assets: CloudflaredRelease["assets"] = {};
  for (const asset of payload.assets ?? []) {
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? "")?.[1];
    if (sha256 && ASSET_NAMES.includes(asset.name)) assets[asset.name] = { url: asset.browser_download_url, apiUrl: asset.url, sha256 };
  }
  if (!Object.keys(assets).length) throw new CloudflaredReleaseError(`cloudflared ${payload.tag_name} was published without checksums, so its files cannot be verified`);
  const release = { version: payload.tag_name, assets };
  releases.set(release.version, release);
  return release;
}
