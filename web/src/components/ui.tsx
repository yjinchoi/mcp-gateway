import { type ReactNode, useEffect, useRef, useState } from 'react';
import { copyText, statusTone, STATUS_LABEL } from '../util';

export function Button(
  props: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' | 'default'; small?: boolean },
) {
  const { variant = 'default', small, className = '', ...rest } = props;
  return <button {...rest} className={`btn btn-${variant}${small ? ' btn-sm' : ''} ${className}`} />;
}

export function Badge({ tone = 'muted', children }: { tone?: 'ok' | 'warn' | 'bad' | 'muted' | 'info'; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

const ICON: Record<string, string> = { ok: '●', warn: '▲', bad: '✕', muted: '○', info: '●' };

export function StatusBadge({ status }: { status: string }) {
  const tone = statusTone(status);
  return (
    <Badge tone={tone}>
      <span aria-hidden="true">{ICON[tone]}</span> {STATUS_LABEL[status] ?? status}
    </Badge>
  );
}

export function OnlineDot({ online }: { online: boolean }) {
  return (
    <span className={`dot ${online ? 'dot-on' : 'dot-off'}`} title={online ? '연결됨' : '오프라인'}>
      <span className="sr-only">{online ? '연결됨' : '오프라인'}</span>
    </span>
  );
}

export function Card({ title, actions, children, className = '' }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="card-head">
          {title && <h2>{title}</h2>}
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function ErrorText({ error }: { error: string | null | undefined }) {
  return error ? (
    <div className="alert alert-bad" role="alert">
      {error}
    </div>
  ) : null;
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  // Keep the latest onClose without re-running the open/close effect: callers usually pass
  // an inline arrow, and re-opening the dialog on every render would steal focus.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    // showModal() focuses the first focusable element (the close button); prefer the first field.
    const field = d.querySelector<HTMLElement>('.modal-body input:not([type=hidden]), .modal-body textarea, .modal-body select');
    field?.focus();
    const onCancel = (e: Event) => {
      e.preventDefault();
      onCloseRef.current();
    };
    d.addEventListener('cancel', onCancel);
    return () => {
      d.removeEventListener('cancel', onCancel);
      d.close();
    };
  }, []);
  return (
    <dialog ref={ref} className={`modal${wide ? ' modal-wide' : ''}`} aria-label={title}>
      <header className="modal-head">
        <h2>{title}</h2>
        <button className="icon-btn" onClick={() => onCloseRef.current()} aria-label="닫기">
          ✕
        </button>
      </header>
      <div className="modal-body">{children}</div>
    </dialog>
  );
}

export function CopyField({ value, secret, multiline }: { value: string; secret?: boolean; multiline?: boolean }) {
  const [copied, setCopied] = useState(false);
  const [shown, setShown] = useState(!secret);
  const display = shown ? value : value.slice(0, 14) + '•'.repeat(24);
  return (
    <div className={`copy${multiline ? ' copy-multi' : ''}`}>
      {multiline ? <pre>{display}</pre> : <code>{display}</code>}
      <div className="copy-actions">
        {secret && (
          <Button small variant="ghost" onClick={() => setShown(!shown)}>
            {shown ? '숨기기' : '보기'}
          </Button>
        )}
        <Button
          small
          variant="ghost"
          onClick={async () => {
            if (await copyText(value)) {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }
          }}
        >
          {copied ? '복사됨' : '복사'}
        </Button>
      </div>
    </div>
  );
}

export function Confirm({
  title,
  message,
  confirmLabel = '확인',
  danger,
  onConfirm,
  onClose,
}: {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={title} onClose={onClose}>
      <p>{message}</p>
      <ErrorText error={err} />
      <div className="form-actions">
        <Button onClick={onClose}>취소</Button>
        <Button
          variant={danger ? 'danger' : 'primary'}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
              onClose();
            } catch (e) {
              setErr((e as Error).message);
              setBusy(false);
            }
          }}
        >
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" aria-hidden="true" />
      <span>{label}</span>
    </label>
  );
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}
