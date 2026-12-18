import { useEffect, useState } from 'react';
import { Check, Download } from 'lucide-react';
import { actionErrorMessage } from '../shared/action-error';

/**
 * Saves a copy of a finished picture wherever you pick. Every result is already kept in
 * the Library; this is for getting one out to a folder of your own. Give it the picture's id
 * as its key, so it starts fresh for each picture.
 */
export function SaveCopyButton({ recordId, disabled }: { recordId: string; disabled?: boolean }) {
  const [state, setState] = useState<'idle' | 'busy' | 'saved'>('idle');
  const [error, setError] = useState('');
  useEffect(() => {
    if (state !== 'saved') return;
    const timer = window.setTimeout(() => setState('idle'), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);
  return (
    <button
      type="button"
      className="ed-btn"
      disabled={disabled || state === 'busy'}
      title={error || 'Save a copy anywhere you like. It is already in your Library.'}
      onClick={async () => {
        setState('busy');
        setError('');
        try {
          setState((await window.latent.exportOutput(recordId)) ? 'saved' : 'idle');
        } catch (reason) {
          setError(`Couldn't save it. ${actionErrorMessage(reason)}`);
          setState('idle');
        }
      }}
    >
      {state === 'saved' ? <Check size={15} /> : <Download size={15} />}
      {state === 'saved' ? 'Saved' : error ? 'Try saving again' : 'Save'}
    </button>
  );
}
