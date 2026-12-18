import { useEffect, useRef } from 'react';
import { Paintbrush, PenLine } from 'lucide-react';
import { Modal } from './ui';

export type EditTool = 'qwen' | 'inpaint';

const TOOLS: Array<{ tool: EditTool; name: string; what: string; good: string; Icon: typeof PenLine }> = [
  {
    tool: 'qwen',
    name: 'Qwen Edit',
    what: 'Say what to change in plain words.',
    good: 'Good for big changes, new outfits, backgrounds and poses.',
    Icon: PenLine,
  },
  {
    tool: 'inpaint',
    name: 'Inpaint',
    what: 'Paint a spot and your SDXL model and LoRAs redraw it.',
    good: 'Good for fixing faces and hands, and keeping your style.',
    Icon: Paintbrush,
  },
];

/** Asked when you press Edit on a picture: which of the two Edit tools should open it. */
export function EditToolChooser({
  last,
  thumbnail,
  onChoose,
  onClose,
}: {
  /** The tool used last time. It gets the focus, so Enter picks it again. */
  last: EditTool;
  thumbnail?: string;
  onChoose(tool: EditTool): void;
  onClose(): void;
}) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <Modal title="Edit this picture with" onClose={onClose}>
      <div className="edit-chooser">
        {thumbnail && <img src={thumbnail} alt="" />}
        {TOOLS.map(({ tool, name, what, good, Icon }) => (
          <button type="button" key={tool} ref={tool === last ? first : undefined} onClick={() => onChoose(tool)}>
            <Icon size={20} />
            <strong>{name}</strong>
            <span>{what}</span>
            <small>{good}</small>
            {tool === last && <em>Used last</em>}
          </button>
        ))}
      </div>
    </Modal>
  );
}
