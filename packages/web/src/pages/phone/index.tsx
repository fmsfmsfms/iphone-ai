// Phone: nothing but the iPhone, with its controls in a bar below that can be
// hidden (and stays hidden). Shortcuts: C the bar, T type text, M manual
// control, R refresh; the arrow keys and the wheel scroll (TouchSurface).

import '../live/messages';
import './messages';

import { ChevronDown, ChevronUp, Hand, Keyboard, SquareArticle } from '@gravity-ui/icons';
import { Button } from '@heroui/react';
import { useRef, useState, type ReactNode } from 'react';

import { IconButton } from '../../components/IconButton';
import { PhoneViewer } from '../../components/phone/PhoneViewer';
import { refreshScreen, scrollScreen } from '../../components/phone/phone-actions';
import { isTypingTarget, openDialog, useWindowKeydown } from '../../lib/hotkeys';
import { useI18n } from '../../lib/i18n';
import { readJson, STORAGE_KEYS, writeJson } from '../../lib/storage';
import { appStore } from '../../state/store';
import { NAV_BUTTONS, OpenAppForm, SCROLL_BUTTONS, TypeTextForm, usePhoneControls } from '../live/phone-controls';
import { useManualControl } from '../live/useManualControl';

type Field = 'app' | 'type' | null;
const BAR_BUTTON = 'h-10 rounded-xl';

export default function PhonePage() {
  const { t } = useI18n();
  const controls = usePhoneControls();
  const manual = useManualControl();
  const [hidden, setHidden] = useState(() => readJson<boolean>(STORAGE_KEYS.phoneControlsHidden, false) === true);
  const [field, setField] = useState<Field>(null);
  const refreshing = useRef(false);

  const hide = (next: boolean) => {
    setHidden(next);
    writeJson(STORAGE_KEYS.phoneControlsHidden, next);
  };

  useWindowKeydown((e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || isTypingTarget(e.target)) return;
    if (openDialog()) return;
    const key = e.key.toLowerCase();
    if (!['c', 't', 'm', 'r'].includes(key)) return;
    e.preventDefault();
    if (key === 'c') hide(!hidden);
    else if (key === 'm') manual.toggle();
    else if (key === 't') {
      if (hidden) hide(false);
      setField('type');
    } else if (!refreshing.current && appStore.getState().session?.canControl) {
      refreshing.current = true;
      void refreshScreen().finally(() => {
        refreshing.current = false;
      });
    }
  });

  const { reason } = controls;
  const fieldButton = (id: Exclude<Field, null>, label: string, icon: ReactNode) => (
    <IconButton
      label={label}
      icon={icon}
      variant="secondary"
      size="md"
      isSelected={field === id}
      isDisabled={Boolean(reason)}
      disabledReason={reason}
      shortcut={id === 'type' ? ['T'] : undefined}
      onPress={() => setField(field === id ? null : id)}
      className={BAR_BUTTON}
    />
  );

  return (
    <section aria-label={t('phone.title')} className="flex h-full min-h-0 flex-col px-4 pt-3">
      <PhoneViewer interactive bare className="min-h-0 flex-1" />

      <div id="phone-controls" role="group" aria-label={t('phone.controls')} hidden={hidden} className="shrink-0 pt-3">
        {hidden ? null : (
          <div className="mx-auto flex w-fit max-w-full flex-col gap-2">
            {reason ? (
              <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-warning">
                <span>{reason}</span>
                {!manual.enabled && !manual.cannotTurnOn ? (
                  <Button size="sm" variant="primary" onPress={() => manual.request(true)} isPending={manual.pending}>
                    <Hand className="size-3.5" />
                    {t('phone.turnOn')}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {field && !reason ? (
              // A new form for each, so that it gets the focus.
              <div className="mx-auto w-full max-w-md" onKeyDown={(e) => { if (e.key === 'Escape') setField(null); }}>
                {field === 'app' ? <OpenAppForm key="app" controls={controls} autoFocus onSent={() => setField(null)} /> : <TypeTextForm key="type" controls={controls} autoFocus />}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              {NAV_BUTTONS.map((b) => (
                <IconButton
                  key={b.id}
                  label={t(b.labelKey)}
                  icon={b.icon}
                  variant="secondary"
                  size="md"
                  isDisabled={Boolean(reason)}
                  disabledReason={reason}
                  isPending={controls.pending === b.id}
                  onPress={() => void controls.send(b.id, b.action)}
                  className={BAR_BUTTON}
                />
              ))}
              <span aria-hidden className="mx-1 h-6 w-px bg-hairline" />
              {/* Left is left in every language. */}
              <div dir="ltr" className="flex gap-1.5">
                {SCROLL_BUTTONS.map((b) => (
                  <IconButton
                    key={b.direction}
                    label={t(b.labelKey)}
                    icon={b.icon}
                    variant="secondary"
                    size="md"
                    isDisabled={Boolean(reason)}
                    disabledReason={reason}
                    onPress={() => void scrollScreen(b.direction)}
                    className={BAR_BUTTON}
                  />
                ))}
              </div>
              <span aria-hidden className="mx-1 h-6 w-px bg-hairline" />
              {fieldButton('app', t('live.app.title'), <SquareArticle />)}
              {fieldButton('type', t('live.type.title'), <Keyboard />)}
            </div>
          </div>
        )}
      </div>

      <div className="flex shrink-0 justify-center py-1.5">
        <IconButton
          label={t(hidden ? 'phone.controls.show' : 'phone.controls.hide')}
          icon={hidden ? <ChevronUp /> : <ChevronDown />}
          shortcut={['C']}
          onPress={() => hide(!hidden)}
          className="h-4 w-16 min-w-0 rounded-md bg-default/60 p-0 text-muted hover:text-foreground"
        />
      </div>
      {manual.dialog}
    </section>
  );
}
