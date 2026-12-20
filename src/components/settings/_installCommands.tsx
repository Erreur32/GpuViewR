// Shared install-command helpers used by the Add-host and
// Rotate-token modals. Both surfaces hand the operator a ready-to-
// paste shell snippet for the three supported install modes
// (Linux bash, Docker, Windows PowerShell); keeping the templates
// in one place stops the two modals from drifting out of sync (and
// silences SonarCloud's duplicated-lines threshold on these
// settings files).
//
// What lands here is `<host_id>.<one-time code>`: the install scripts
// trade the code for the agent's token (POST /api/agent-enroll).

import { Terminal, Container, Monitor } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Icon from '../ui/icons/IconRegistry';
import { curlScript, windowsScript, type HubEndpoint } from '../../lib/hubEndpoint';
import { WarningBanner } from './_modalParts';

export type InstallMode = 'curl' | 'docker' | 'windows' | 'macos';

export interface InstallCommandSet {
  curl: string;
  docker: string;
  windows: string;
  macos: string;
}

/** The four install commands for a `<host_id>.<code>`. */
export function buildInstallCommands(hub: HubEndpoint, code: string): InstallCommandSet {
  const pin = hub.pin ? ` \\\n  --pin '${hub.pin}'` : '';
  const psPin = hub.pin ? ` -Pin '${hub.pin}'` : '';
  // The installers refuse plain HTTP unless told so.
  const http = hub.url.startsWith('http://');
  const sh = pin + (http ? ' \\\n  --allow-http' : '');
  const ps = psPin + (http ? ' -AllowHttp' : '');
  return {
    curl: `${curlScript(hub, 'install.sh')} | sudo bash -s -- \\\n  --url ${hub.url}${sh} \\\n  --token ${code}`,
    docker: `${curlScript(hub, 'install-agent.sh')} | bash -s -- \\\n  --hub ${hub.url}${sh} \\\n  --token ${code}`,
    windows: windowsScript(hub, `-Url '${hub.url}'${ps} -Token '${code}'`),
    macos: `${curlScript(hub, 'install.mac.sh')} | bash -s -- \\\n  --url ${hub.url}${sh} \\\n  --token ${code}`,
  };
}

/** Shown with commands that carry --allow-http. */
export function PlainHttpWarning({ hub }: Readonly<{ hub: HubEndpoint }>) {
  const { t } = useTranslation();
  return hub.url.startsWith('http://') ? <WarningBanner>{t('hosts.http_warning')}</WarningBanner> : null;
}

/** i18n key for the CopyValueBlock label that names the active
 *  install command. Matches existing keys in
 *  `src/i18n/locales/{en,fr}.json` (`hosts.curl_cmd`, etc.). */
export const LABEL_KEY_BY_MODE: Record<InstallMode, string> = {
  curl: 'hosts.curl_cmd',
  docker: 'hosts.docker_cmd',
  windows: 'hosts.windows_cmd',
  macos: 'hosts.macos_cmd',
};

/** i18n key for the segmented toggle's own tab label (as opposed to
 *  LABEL_KEY_BY_MODE, which names the command block). Used to tell an
 *  admin which tab matches the host's actually-detected install_mode,
 *  since picking the wrong one hands them an uninstall command that
 *  silently does nothing on the remote machine (e.g. `docker rm -f`
 *  on a box that was never running the agent in Docker). */
export const TAB_LABEL_KEY_BY_MODE: Record<InstallMode, string> = {
  curl: 'hosts.install_mode_curl',
  docker: 'hosts.install_mode_docker',
  windows: 'hosts.install_mode_windows',
  macos: 'hosts.install_mode_macos',
};

/** Map an agent's reported install_mode (the wire-side string) to
 *  the modal toggle's UI mode. Falls back to 'curl' (bash binary on
 *  Linux, the most common deployment) when the agent never reported
 *  one or reports a mode this UI doesn't surface yet. */
export function defaultModeFor(installMode: string | null | undefined): InstallMode {
  if (installMode === 'docker') return 'docker';
  if (installMode === 'windows') return 'windows';
  if (installMode === 'macos') return 'macos';
  return 'curl';
}

/** Segmented toggle for the four install modes. Pure presentational
 *  — the parent owns the `mode` state and decides what to do with
 *  the active selection (typically: render `commands[mode]` in a
 *  CopyValueBlock). */
export function InstallModePicker({
  mode, onChange,
}: Readonly<{ mode: InstallMode; onChange: (m: InstallMode) => void }>) {
  const { t } = useTranslation();
  return (
    <div className="seg" role="toolbar" aria-label={t('hosts.install_mode_label')}>
      <button
        type="button"
        className="seg-btn inline-flex items-center gap-1.5"
        aria-pressed={mode === 'curl'}
        onClick={() => onChange('curl')}
      >
        <Terminal size={14} /> {t('hosts.install_mode_curl')}
      </button>
      <button
        type="button"
        className="seg-btn inline-flex items-center gap-1.5"
        aria-pressed={mode === 'docker'}
        onClick={() => onChange('docker')}
      >
        <Container size={14} /> {t('hosts.install_mode_docker')}
      </button>
      <button
        type="button"
        className="seg-btn inline-flex items-center gap-1.5"
        aria-pressed={mode === 'windows'}
        onClick={() => onChange('windows')}
      >
        <Monitor size={14} /> {t('hosts.install_mode_windows')}
      </button>
      <button
        type="button"
        className="seg-btn inline-flex items-center gap-1.5"
        aria-pressed={mode === 'macos'}
        onClick={() => onChange('macos')}
      >
        <Icon name="platform.macos" size={14} /> {t('hosts.install_mode_macos')}
      </button>
    </div>
  );
}
