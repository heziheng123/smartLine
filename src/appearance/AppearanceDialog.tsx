import { Monitor, Moon, Sun } from 'lucide-react';
import { Dialog } from '@/design/dialogs';
import { setAppearance, useAppearance, type AppearanceAccent, type AppearanceMode } from './store';

const modes = [
  { value: 'light', label: '浅色', Icon: Sun },
  { value: 'dark', label: '深色', Icon: Moon },
  { value: 'system', label: '跟随系统', Icon: Monitor },
] satisfies Array<{ value: AppearanceMode; label: string; Icon: typeof Sun }>;

const accents = [
  { value: 'indigo', label: '靛紫' },
  { value: 'blue', label: '雾蓝' },
  { value: 'teal', label: '青绿' },
] satisfies Array<{ value: AppearanceAccent; label: string }>;

export default function AppearanceDialog({ onClose }: { onClose: () => void }) {
  const { mode, accent } = useAppearance();

  return (
    <Dialog title="外观" cancelLabel="完成" onCancel={onClose} overlayClassName="appearance-overlay">
      <div className="appearance-controls">
        <fieldset>
          <legend>显示模式</legend>
          <div className="appearance-options">
            {modes.map(({ value, label, Icon }) => (
              <label key={value}>
                <input type="radio" name="smartline-mode" checked={mode === value}
                  onChange={() => setAppearance({ mode: value })} />
                <span><Icon size={19} aria-hidden="true" />{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>主题色</legend>
          <div className="appearance-options">
            {accents.map(({ value, label }) => (
              <label key={value}>
                <input type="radio" name="smartline-accent" checked={accent === value}
                  onChange={() => setAppearance({ accent: value })} />
                <span><i data-swatch={value} aria-hidden="true" />{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </Dialog>
  );
}
