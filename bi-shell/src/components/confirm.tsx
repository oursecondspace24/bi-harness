import { createRoot } from 'react-dom/client';
import { Dialog } from './ui';

export function confirmInApp(message: string): Promise<boolean> {
  return new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    function finish(answer: boolean) {
      root.unmount();
      host.remove();
      resolve(answer);
    }
    root.render(
      <Dialog
        open
        title="确认操作"
        onClose={() => finish(false)}
        footer={
          <>
            <button type="button" className="ui-confirm-btn" autoFocus onClick={() => finish(false)}>
              取消
            </button>
            <button type="button" className="ui-confirm-btn" data-primary onClick={() => finish(true)}>
              确认
            </button>
          </>
        }
      >
        <p className="ui-confirm-body">{message}</p>
      </Dialog>,
    );
  });
}
