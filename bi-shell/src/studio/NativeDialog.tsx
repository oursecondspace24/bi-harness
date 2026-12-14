import { useEffect, useId, useRef, type ReactNode } from 'react';

interface NativeDialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}

/**
 * Native <dialog> modal wrapper following modern-web-guidance:
 * - Uses showModal() (no manual role="dialog", aria-modal, or focus trap)
 * - Resets dialog.returnValue on close
 * - Prevents background scroll via CSS overscroll-behavior: contain
 */
export function NativeDialog({ open, title, onClose, busy, children, footer }: NativeDialogProps) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    const handleClose = () => {
      dlg.returnValue = '';
      onClose();
    };
    dlg.addEventListener('close', handleClose);
    return () => dlg.removeEventListener('close', handleClose);
  }, [onClose]);

  return (
    <dialog
      ref={ref}
      className="bih-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
    >
      <div className="bih-dialog-head">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="bih-btn" disabled={busy} onClick={onClose} aria-label="关闭弹窗">
          关闭
        </button>
      </div>
      <div className="bih-dialog-body">{children}</div>
      {footer && <div className="bih-dialog-foot">{footer}</div>}
    </dialog>
  );
}
