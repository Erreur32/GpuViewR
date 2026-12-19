// Where the install commands shown by the UI send a remote machine.

export interface AgentTls { port: number; pin: string }
export interface HubEndpoint { url: string; pin: string | null }

/** `https`: the hub is reached through a TLS proxy, with a real certificate.
 *  Otherwise prefer the hub's own HTTPS port when it is open. */
export function hubEndpoint(
  agentTls: AgentTls | null,
  loc: Pick<Location, 'protocol' | 'host' | 'hostname'> = globalThis.location,
  https = loc.protocol === 'https:',
): HubEndpoint {
  if (https) return { url: `https://${loc.host}`, pin: null };
  if (agentTls) return { url: `https://${loc.hostname}:${agentTls.port}`, pin: agentTls.pin };
  return { url: `http://${loc.host}`, pin: null };
}

/** curl flags that check the hub by its key. Empty without a pin. */
export function pinFlags({ pin }: HubEndpoint): string {
  return pin ? `-k --pinnedpubkey 'sha256//${pin}' ` : '';
}

export function curlScript(hub: HubEndpoint, script: string): string {
  return `curl -fsSL ${pinFlags(hub)}${hub.url}/${script}`;
}

/** Refreshes a systemd agent from its env file, no code needed. With a pin it
 *  also moves the agent to the hub's HTTPS port. */
export function systemdUpgrade(hub: HubEndpoint): string {
  const move = hub.pin ? ` --url ${hub.url} --pin '${hub.pin}'` : '';
  return `${curlScript(hub, 'install.sh')} | sudo bash -s -- --upgrade${move}`;
}

/** PowerShell: download install.ps1 to a file, then run it with `args`. */
export function windowsScript(hub: HubEndpoint, args: string): string {
  const file = String.raw`$env:TEMP\gpvr-install.ps1`;
  const download = hub.pin
    ? `curl.exe -fsS ${pinFlags(hub)}-o "${file}" ${hub.url}/install.ps1`
    : `iwr ${hub.url}/install.ps1 -OutFile "${file}" -UseBasicParsing`;
  // Removed first: a refused download must not run an older copy.
  return `Set-ExecutionPolicy Bypass -Scope Process -Force\nrm "${file}" -ErrorAction SilentlyContinue\n${download}\n& "${file}" ${args}`;
}
