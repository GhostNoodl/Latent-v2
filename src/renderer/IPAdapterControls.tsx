import { useEffect, useRef, useState } from 'react';
import { Download, ImagePlus, Paintbrush, Wrench, X } from 'lucide-react';
import type { SourceImageAsset } from '../shared/source-types';
import type { GenerationRecord, ModelFamily } from '../shared/types';
import type { IPAdapterSettings, IPAdapterStatus } from '../shared/ipadapter-types';
import { CHARACTER_RELEASE, IPADAPTER_RELEASE } from '../shared/ipadapter-release';
import { droppedImage, imageDropProps, sourceFromDrop } from './image-drag';
import { Busy, Notice } from './ui';
import './ipadapter.css';

export interface IPAdapterControlsProps {
  /** Composer ownership changes invalidate a pending import, even when the style settings stay absent. */
  draftRevision?: unknown;
  family: ModelFamily;
  value?: IPAdapterSettings;
  sources: SourceImageAsset[];
  /** Saved pictures, so one dragged in from the Library or a strip is recognised. */
  records?: GenerationRecord[];
  /** The picture on the canvas, offered as a one-click style picture. */
  selected?: GenerationRecord;
  status: IPAdapterStatus;
  disabledReason?: string;
  onChange(value: IPAdapterSettings | undefined): void;
  onImportSource(): Promise<SourceImageAsset | null>;
  onSetup(repair: boolean): Promise<unknown>;
  /** Downloads the extra Character files. */
  onSetupCharacter(): Promise<unknown>;
  onCancelSetup(): Promise<unknown> | void;
}

const MODES = [
  {
    id: 'character',
    label: 'Character',
    hint: 'Copies who’s in it: hair, face and outfit, in a new pose and place. Made for anime models. The art style comes along too.',
  },
  { id: 'style', label: 'Look', hint: 'Copies the colors, lighting and art style. Your prompt decides what’s in it.' },
  { id: 'composition', label: 'Layout', hint: 'Copies where things sit in the frame. Your prompt decides the look.' },
  { id: 'balanced', label: 'Both', hint: 'Copies as much as it can: look, layout and some of the subject too.' },
] as const;

/** Starting strength per mode: Look and Layout need a firm push, Both overpowers the prompt quickly. */
export const startingWeight = (mode: IPAdapterSettings['mode'], family: ModelFamily) =>
  mode === 'character'
    ? 0.5
    : mode === 'balanced'
      ? family === 'illustrious'
        ? 0.3
        : 0.6
      : mode === 'style'
        ? 0.8
        : 0.9;

export function ipAdapterSettingsForSource(
  source: SourceImageAsset,
  family: ModelFamily,
  existing?: IPAdapterSettings,
  mode: IPAdapterSettings['mode'] = 'style',
): IPAdapterSettings {
  return {
    ...(existing ?? {
      mode,
      weight: startingWeight(mode, family),
      startPercent: 0,
      endPercent: 1,
      framing: 'center-crop',
    }),
    sourceId: source.id,
    sourceSha256: source.normalized.sha256,
  };
}

/** A slider in percent with a box you can type into. */
function Percent({
  label,
  max,
  value,
  onChange,
}: {
  label: string;
  max: number;
  value: number;
  onChange(value: number): void;
}) {
  const percent = Math.round(value * 100);
  const [text, setText] = useState(String(percent));
  const [shown, setShown] = useState(percent);
  if (shown !== percent) {
    setShown(percent);
    setText(String(percent));
  }
  const valid = (raw: string) => {
    const next = Number(raw);
    return raw.trim() && Number.isFinite(next) && next >= 0 && next <= max ? Math.round(next) : undefined;
  };
  return (
    <div className="style-slider">
      <span>
        <span>{label}</span>
        <span className="style-number">
          <input
            type="number"
            aria-label={`${label} number`}
            min={0}
            max={max}
            step={5}
            value={text}
            onChange={event => {
              setText(event.target.value);
              const next = valid(event.target.value);
              if (next !== undefined) onChange(next / 100);
            }}
            onBlur={() => setText(String(valid(text) ?? percent))}
          />
          <span className="muted">%</span>
        </span>
      </span>
      <input
        type="range"
        aria-label={label}
        min={0}
        max={max}
        step={5}
        value={percent}
        onChange={event => onChange(Number(event.target.value) / 100)}
      />
    </div>
  );
}

export function IPAdapterControls({
  draftRevision,
  family,
  value,
  sources,
  records = [],
  selected,
  status,
  disabledReason,
  onChange,
  onImportSource,
  onSetup,
  onSetupCharacter,
  onCancelSetup,
}: IPAdapterControlsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dropOver, setDropOver] = useState(false);
  const flyout = useRef<HTMLDetailsElement>(null);
  const latest = useRef({ value, family });
  latest.current = { value, family };
  const ownership = useRef({ draftRevision, value, family, revision: 0 });
  if (
    ownership.current.draftRevision !== draftRevision ||
    ownership.current.value !== value ||
    ownership.current.family !== family
  )
    ownership.current = { draftRevision, value, family, revision: ownership.current.revision + 1 };
  const mounted = useRef(true),
    importRequest = useRef(0),
    working = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      importRequest.current++;
    };
  }, []);
  const source = sources.find(item => item.id === value?.sourceId);
  const ready = status.state === 'ready';
  const settingUp = status.state === 'staging' || status.state === 'activating';
  const tooBig = source && source.normalized.width * source.normalized.height > 4 * 1024 * 1024;
  const mode = MODES.find(item => item.id === value?.mode) ?? MODES[1];
  const character = status.character;
  const needsCharacter = value?.mode === 'character' && character.state !== 'ready';
  const recent = sources.filter(item => item.id !== value?.sourceId).slice(0, 5);

  function choose(picked: SourceImageAsset) {
    importRequest.current++;
    onChange(ipAdapterSettingsForSource(picked, latest.current.family, latest.current.value));
    setError('');
  }
  function change(patch: Partial<IPAdapterSettings>) {
    importRequest.current++;
    if (latest.current.value) onChange({ ...latest.current.value, ...patch });
  }
  async function run(task: () => Promise<unknown>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  /** Picks whatever `load` brings back, unless the draft moved on while it was loading. */
  async function pick(load: () => Promise<SourceImageAsset | null>) {
    const request = ++importRequest.current,
      revision = ownership.current.revision;
    const picked = await load();
    if (picked && mounted.current && request === importRequest.current && revision === ownership.current.revision)
      choose(picked);
  }
  const keep = async (picked: Promise<SourceImageAsset>) => window.latent.keepSource((await picked).id);

  return (
    <details
      className={`advanced ipadapter-controls tune-flyout ${dropOver ? 'drop-over' : ''}`}
      ref={flyout}
      {...imageDropProps(
        setDropOver,
        transfer => {
          const drop = droppedImage(transfer, records);
          if (flyout.current) flyout.current.open = true;
          if (!drop) return setError('Drop a PNG, JPG or WebP picture.');
          void run(() => pick(() => keep(sourceFromDrop(drop))));
        },
        busy || !ready,
      )}
    >
      <summary>
        <Paintbrush size={15} />
        Style from an image{value && <span className="extra-status">On</span>}
      </summary>
      <div className="advanced-grid">
        {!ready ? (
          <>
            <p className="muted small">
              Show Latent a picture and it borrows from it for your next one: the look, the layout, or the character in
              it. Your prompt still decides the rest. Works with SDXL and Illustrious models.
            </p>
            {settingUp ? (
              <div className="ipadapter-setup">
                <Busy active />
                <progress max={100} value={status.progress ?? 0} />
                <span className="muted small">{status.message}</span>
                <button type="button" onClick={() => void run(async () => onCancelSetup())}>
                  <X size={13} />
                  Cancel
                </button>
              </div>
            ) : status.state === 'error' ? (
              <>
                <Notice error>{status.message}</Notice>
                <div className="button-row">
                  <button type="button" disabled={busy} onClick={() => void run(() => onSetup(true))}>
                    <Wrench size={14} />
                    Repair
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="button-row">
                  <button type="button" disabled={busy} onClick={() => void run(() => onSetup(false))}>
                    <Download size={14} />
                    {status.state === 'staged' ? 'Finish setup' : 'Get it · 3.4 GB'}
                  </button>
                </div>
                <p className="muted small">
                  {status.state === 'staged'
                    ? 'It’s downloaded. The engine restarts by itself to finish, so let the queue empty first.'
                    : 'One-time download. The engine restarts by itself at the end.'}
                </p>
              </>
            )}
            {error && <Notice error>{error}</Notice>}
            <details className="ipadapter-provenance">
              <summary>What gets downloaded</summary>
              <a href={IPADAPTER_RELEASE.modelCardUrl} target="_blank" rel="noreferrer">
                IP-Adapter Plus for SDXL · Apache-2.0
              </a>
              <a href={IPADAPTER_RELEASE.encoderOriginUrl} target="_blank" rel="noreferrer">
                The image reader it uses (CLIP ViT-H) · MIT
              </a>
              <a href={IPADAPTER_RELEASE.codeSourceUrl} target="_blank" rel="noreferrer">
                IPAdapter Plus engine add-on · GPL-3.0
              </a>
            </details>
          </>
        ) : (
          <>
            <div className="style-pick">
              <button
                type="button"
                className={`style-thumb ${source ? value?.framing : 'empty'}`}
                disabled={busy}
                title="Pick a picture from your PC"
                onClick={() => void run(() => pick(onImportSource))}
              >
                {source ? (
                  <img src={`latent-asset://source/${source.id}`} alt={`Style picture: ${source.name}`} />
                ) : (
                  <>
                    <ImagePlus size={20} />
                    <span>Pick or drop a picture</span>
                  </>
                )}
              </button>
              <div className="style-pick-side">
                {value ? (
                  <>
                    <strong title={source?.name}>{source?.name ?? 'Missing picture'}</strong>
                    <div className="style-modes" role="radiogroup" aria-label="What to copy">
                      {MODES.map(item => (
                        <button
                          key={item.id}
                          type="button"
                          role="radio"
                          aria-checked={value.mode === item.id}
                          className={value.mode === item.id ? 'active' : ''}
                          title={item.hint}
                          onClick={() =>
                            // A strength left at its starting point follows the mode; one you set stays put.
                            change({
                              mode: item.id,
                              ...(value.weight === startingWeight(value.mode, family)
                                ? { weight: startingWeight(item.id, family) }
                                : {}),
                            })
                          }
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                    <p className="muted small">{mode.hint}</p>
                  </>
                ) : (
                  <p className="muted small">
                    Latent borrows this picture’s look, layout or character for your next one. Your prompt decides the
                    rest.
                  </p>
                )}
                <div className="button-row">
                  {selected && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void run(() => pick(() => keep(window.latent.useOutputAsSource(selected.id))))}
                    >
                      Use the one on screen
                    </button>
                  )}
                  {value && (
                    <button
                      type="button"
                      onClick={() => {
                        importRequest.current++;
                        onChange(undefined);
                      }}
                    >
                      <X size={13} />
                      Turn off
                    </button>
                  )}
                </div>
              </div>
            </div>
            {recent.length > 0 && (
              <div className="style-recent" aria-label="Recent pictures">
                {recent.map(item => (
                  <button key={item.id} type="button" title={item.name} disabled={busy} onClick={() => choose(item)}>
                    <img src={`latent-asset://source/${item.id}`} alt={item.name} loading="lazy" />
                  </button>
                ))}
              </div>
            )}
            {needsCharacter && (
              <div className="style-character-get">
                {character.state === 'downloading' ? (
                  <div className="ipadapter-setup">
                    <Busy active />
                    <progress max={100} value={character.progress ?? 0} />
                    <span className="muted small">{character.message}</span>
                    <button type="button" onClick={() => void run(async () => onCancelSetup())}>
                      <X size={13} />
                      Cancel
                    </button>
                  </div>
                ) : (
                  <>
                    {character.state === 'error' && <Notice error>{character.message}</Notice>}
                    <div className="button-row">
                      <button type="button" disabled={busy} onClick={() => void run(onSetupCharacter)}>
                        <Download size={14} />
                        {character.state === 'error' ? 'Try again' : 'Get Character · 5.1 GB'}
                      </button>
                      <a href={CHARACTER_RELEASE.pageUrl} target="_blank" rel="noreferrer" className="muted small">
                        What is it?
                      </a>
                    </div>
                    <p className="muted small">
                      Character uses its own files, trained on anime models. One-time download, no restart.
                    </p>
                  </>
                )}
              </div>
            )}
            {value && (
              <>
                <Percent label="Strength" max={150} value={value.weight} onChange={weight => change({ weight })} />
                {value.weight === 0 && <p className="muted small">At 0% the style picture does nothing.</p>}
                {value.mode === 'character' && value.weight > 0.6 && (
                  <p className="muted small">
                    Above 60% the old background and pose start leaking in. 40 to 60% is the sweet spot.
                  </p>
                )}
                <details className="style-more">
                  <summary>More</summary>
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={value.framing === 'stretch'}
                      onChange={event => change({ framing: event.target.checked ? 'stretch' : 'center-crop' })}
                    />
                    Squash the whole picture in
                  </label>
                  <p className="muted small">
                    Latent looks at a square. Normally that’s the middle of the picture; this squeezes all of it in
                    instead.
                  </p>
                  <Percent
                    label="Starts at"
                    max={95}
                    value={value.startPercent}
                    onChange={startPercent =>
                      change({ startPercent, endPercent: Math.max(value.endPercent, startPercent + 0.05) })
                    }
                  />
                  <Percent
                    label="Stops at"
                    max={100}
                    value={value.endPercent}
                    onChange={endPercent =>
                      change({
                        endPercent: Math.max(0.05, endPercent),
                        startPercent: Math.min(value.startPercent, Math.max(0.05, endPercent) - 0.05),
                      })
                    }
                  />
                  <p className="muted small">
                    How far through making the picture the style applies. Stopping early (say 70%) leaves the prompt
                    more room for fine detail.
                  </p>
                </details>
              </>
            )}
            {value && (!source || source.normalized.sha256 !== value.sourceSha256) && (
              <Notice error>That picture is gone or was changed. Pick it again.</Notice>
            )}
            {value && tooBig && <Notice error>That picture is too big (over 4 megapixels). Pick a smaller one.</Notice>}
            {value && disabledReason && <Notice>{disabledReason}</Notice>}
            {error && <Notice error>{error}</Notice>}
          </>
        )}
      </div>
    </details>
  );
}
