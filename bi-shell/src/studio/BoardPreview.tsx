import type { ComponentProps } from 'react';
import { StudioCanvas } from './StudioCanvas';
import { StudioHtml } from './StudioHtml';

type Props = ComponentProps<typeof StudioCanvas> & { visible: boolean };

export default function BoardPreview({ visible, ...canvas }: Props) {
  return (
    <StudioHtml visible={visible}>
      <StudioCanvas {...canvas} />
    </StudioHtml>
  );
}
