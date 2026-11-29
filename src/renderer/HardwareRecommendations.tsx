import { Cpu, RefreshCw } from 'lucide-react';
import type { HardwareOomAdvice, HardwareProfilesStatus } from '../shared/hardware-profile-types';
import './hardware-recommendations.css';
export interface HardwareRecommendationsProps {
  status: HardwareProfilesStatus;
  busy?: boolean;
  draftChanged?: boolean;
  oomAdvice?: HardwareOomAdvice;
  error?: string;
  draftInvalid?: boolean;
  onRefresh(): void;
  onRecommend(): void;
  onApply(profileId: string, reportId: string): void;
  onApplyBackend(reportId: string): void;
}
/** One line about this PC for the top of the Engine tab, with a refresh button. */
export function HardwareSummary({
  status,
  busy = false,
  onRefresh,
}: {
  status: HardwareProfilesStatus;
  busy?: boolean;
  onRefresh(): void;
}) {
  const working = busy || status.state === 'refreshing';
  const inventory = status.inventory;
  const gpu = inventory?.gpus[0];
  return (
    <p className="hardware-line">
      <Cpu size={14} />
      <span>
        {inventory
          ? [
              gpu ? `${gpu.name} · ${(gpu.vramMiB / 1024).toFixed(0)} GB` : 'No NVIDIA card found',
              `${(inventory.ramBytes / 1073741824).toFixed(0)} GB RAM`,
            ].join(' · ')
          : "Your PC hasn't been checked yet"}
      </span>
      <button
        type="button"
        className="icon-button"
        disabled={working}
        onClick={onRefresh}
        title="Check this PC again, for example after changing your graphics card"
        aria-label="Check this PC again"
      >
        <RefreshCw size={14} className={working ? 'spin' : ''} />
      </button>
    </p>
  );
}

/** The full list of what Latent found, for the Logs tab. */
export function HardwareDetails({ status }: { status: HardwareProfilesStatus }) {
  const inventory = status.inventory;
  if (!inventory) return <p className="muted">Not checked yet. Use the refresh button on the Engine tab.</p>;
  return (
    <>
      <p className="muted small">Checked {new Date(inventory.observedAt).toLocaleString()}.</p>
      {inventory.messages.map(message => (
        <p className="muted small" key={message}>
          {message}
        </p>
      ))}
      <dl className="metadata">
        <dt>Detection</dt>
        <dd>{inventory.detection}</dd>
        <dt>Device the engine uses</dt>
        <dd>{inventory.activeDevice?.name ?? 'Start the engine to see this'}</dd>
        <dt>NVIDIA cards</dt>
        <dd>
          {inventory.gpus.length
            ? inventory.gpus
                .map(gpu => `${gpu.name} · ${(gpu.vramMiB / 1024).toFixed(1)} GB · driver ${gpu.driver}`)
                .join('; ')
            : 'None found'}
        </dd>
        <dt>System</dt>
        <dd>
          {inventory.os} · {inventory.arch} · {(inventory.ramBytes / 1073741824).toFixed(1)} GB RAM
        </dd>
        <dt>Engine</dt>
        <dd>
          {inventory.runtimeIdentity
            ? `${inventory.runtimeIdentity.data.comfy.observedVersion ?? 'Unknown Comfy version'} · ${inventory.runtimeIdentity.sha256.slice(0, 12)}`
            : 'Start the engine to see its version'}
        </dd>
      </dl>
    </>
  );
}
