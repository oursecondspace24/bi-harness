import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DataTableBlock } from './DataTableBlock';

describe('DataTableBlock built-in CSV export button', () => {
  const sampleData = {
    widget_id: 'w_dt',
    columns: ['period', 'rate'],
    rows: [{ period: '2026-11', rate: 62.5 }],
  };

  it('renders built-in download button when download_filename is configured', () => {
    const html = renderToStaticMarkup(
      <DataTableBlock
        widget={{
          id: 'w_dt',
          type: 'data_table',
          title: '续费明细',
          download_filename: 'renewal_detail.csv',
          columns: [
            { field: 'period', label: '周期', format: 'text' },
            { field: 'rate', label: '续费率', format: 'percent' },
          ],
        }}
        data={sampleData}
      />,
    );
    expect(html).toContain('下载明细');
    expect(html).toContain('62.5%');
  });

  it('omits download button when download_filename is not set', () => {
    const html = renderToStaticMarkup(
      <DataTableBlock
        widget={{
          id: 'w_dt2',
          type: 'data_table',
          title: '普通表',
          columns: [{ field: 'period', label: '周期', format: 'text' }],
        }}
        data={sampleData}
      />,
    );
    expect(html).not.toContain('下载明细');
  });
});
