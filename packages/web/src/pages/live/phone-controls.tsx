// The buttons that act on the iPhone, for the device panel of Live Control and
// for the Phone page.

import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ArrowUturnCcwLeft, House, Layers, Magnifier, PaperPlane, SquareArticle } from '@gravity-ui/icons';
import type { DeviceAction } from '@iphone-ai/shared';
import { Button, Input, TextField } from '@heroui/react';
import { useState, type ReactNode, type RefObject } from 'react';

import { sendManualAction } from '../../components/phone/phone-actions';
import { manualInputAvailability } from '../../lib/device-state';
import { useI18n } from '../../lib/i18n';
import type { ScrollDirection } from '../../lib/phone-scroll';
import { useActiveRun, useActiveTask, useAppStore } from '../../state/store';

export const NAV_BUTTONS: { id: string; labelKey: string; hintKey: string; icon: ReactNode; action: DeviceAction }[] = [
  { id: 'home', labelKey: 'live.nav.home', hintKey: 'live.nav.homeHint', icon: <House />, action: { kind: 'press_home' } },
  { id: 'back', labelKey: 'live.nav.back', hintKey: 'live.nav.backHint', icon: <ArrowUturnCcwLeft className="rtl:-scale-x-100" />, action: { kind: 'press_back' } },
  { id: 'switcher', labelKey: 'live.nav.appSwitcher', hintKey: 'live.nav.appSwitcherHint', icon: <Layers />, action: { kind: 'press_app_switcher' } },
  { id: 'spotlight', labelKey: 'live.nav.spotlight', hintKey: 'live.nav.spotlightHint', icon: <Magnifier />, action: { kind: 'spotlight' } },
];

export const SCROLL_BUTTONS: { direction: ScrollDirection; labelKey: string; icon: ReactNode }[] = [
  { direction: 'up', labelKey: 'live.scroll.up', icon: <ArrowUp /> },
  { direction: 'down', labelKey: 'live.scroll.down', icon: <ArrowDown /> },
  { direction: 'left', labelKey: 'live.scroll.left', icon: <ArrowLeft /> },
  { direction: 'right', labelKey: 'live.scroll.right', icon: <ArrowRight /> },
];

export function usePhoneControls() {
  const { t } = useI18n();
  const status = useAppStore((s) => s.status);
  const settings = useAppStore((s) => s.settings);
  const session = useAppStore((s) => s.session);
  const frame = useAppStore((s) => s.frame);
  const activeTask = useActiveTask();
  const activeRun = useActiveRun();
  const [pending, setPending] = useState<string | null>(null);
  const availability = manualInputAvailability({ status, settings, session, activeTask, activeRun });

  const send = async (id: string, action: DeviceAction): Promise<boolean> => {
    setPending(id);
    try {
      const result = await sendManualAction(action, { geometryId: status?.mirroring.geometry?.geometryId ?? null, frameSeq: frame?.seq ?? null });
      return Boolean(result?.ok);
    } finally {
      setPending(null);
    }
  };

  return { usb: status?.server.usb === true, reason: availability.allowed ? null : t(availability.reasonKey ?? 'input.reason.loading'), pending, send };
}

export type PhoneControls = ReturnType<typeof usePhoneControls>;

function FieldForm({
  id,
  controls,
  make,
  label,
  placeholder,
  maxLength,
  button,
  icon,
  primary = false,
  trim = false,
  fieldRef,
  autoFocus = false,
  onSent,
}: {
  id: string;
  controls: PhoneControls;
  make: (value: string) => DeviceAction;
  label: string;
  placeholder: string;
  maxLength: number;
  button: string;
  icon: ReactNode;
  primary?: boolean;
  trim?: boolean;
  fieldRef?: RefObject<HTMLInputElement | null>;
  autoFocus?: boolean;
  onSent?: () => void;
}) {
  const [text, setText] = useState('');
  const value = trim ? text.trim() : text;
  const disabled = Boolean(controls.reason);
  const submit = async () => {
    if (!value || !(await controls.send(id, make(value)))) return;
    setText('');
    onSent?.();
  };
  return (
    <form
      className="flex items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <TextField value={text} onChange={setText} isDisabled={disabled} className="min-w-0 flex-1" aria-label={label} autoFocus={autoFocus}>
        <Input ref={fieldRef} variant="secondary" placeholder={placeholder} maxLength={maxLength} autoComplete="off" spellCheck={false} />
      </TextField>
      <Button type="submit" size="sm" variant={primary ? 'primary' : 'secondary'} className="h-9" isDisabled={disabled || !value} isPending={controls.pending === id}>
        {icon}
        {button}
      </Button>
    </form>
  );
}

interface FormProps {
  controls: PhoneControls;
  fieldRef?: RefObject<HTMLInputElement | null>;
  autoFocus?: boolean;
  onSent?: () => void;
}

export function OpenAppForm(props: FormProps) {
  const { t } = useI18n();
  return (
    <FieldForm
      {...props}
      id="launch"
      make={(name) => ({ kind: 'launch_app', name })}
      label={t('live.app.label')}
      placeholder={t('live.app.placeholder')}
      maxLength={120}
      button={t('live.app.open')}
      icon={<SquareArticle className="size-3.5" />}
      trim
    />
  );
}

export function TypeTextForm(props: FormProps) {
  const { t } = useI18n();
  return (
    <FieldForm
      {...props}
      id="type"
      make={(text) => ({ kind: 'type_text', text })}
      label={t('live.type.label')}
      placeholder={t('live.type.placeholder')}
      maxLength={2000}
      button={t('live.type.send')}
      icon={<PaperPlane className="size-3.5 rtl:-scale-x-100" />}
      primary
    />
  );
}
