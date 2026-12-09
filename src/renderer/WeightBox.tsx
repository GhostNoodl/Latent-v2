import { useState, type InputHTMLAttributes } from 'react';

/**
 * A number box for LoRA weights. Emptying it while typing keeps the last weight instead of
 * quietly turning it into 0; leaving the box empty puts the last weight back.
 */
export function WeightBox({
  value,
  onChange,
  ...rest
}: { value: number; onChange(value: number): void } & Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'type'
>) {
  const [typing, setTyping] = useState<string>();
  return (
    <input
      {...rest}
      type="number"
      value={typing ?? value}
      onChange={event => {
        const text = event.target.value;
        setTyping(text);
        const next = Number(text);
        if (text.trim() !== '' && Number.isFinite(next)) onChange(next);
      }}
      onBlur={event => {
        setTyping(undefined);
        rest.onBlur?.(event);
      }}
    />
  );
}
