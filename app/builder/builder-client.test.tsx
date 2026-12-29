import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '@/db/block';
import type { DocumentSnapshot } from '@/db/document-service';

import BuilderClient, { assembleMarkdown, blockToItem, type EditorItem } from './builder-client';

// builder 全体を描画する結合試験で、1件が CPU だけで数秒かかる。単体実行で通る試験が、全体実行で他の worker や
// 隔離 DB の起動と CPU を取り合った時だけ既定の 5 秒（findBy は 1 秒）を越えて落ちていた（#595 の 6 件、
// 5,072〜6,009ms のタイムアウトと alertdialog の未検出）。全体実行の中では単体の約 3.5 倍に延びる実測に合わせて余裕を取る。
vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 5_000 });

// TRPCClientError.data.code を実クラスで組み立てる（instanceof チェックを本物にするため）。
function trpcClientError(code: string): TRPCClientError<never> {
  return new TRPCClientError(code, { result: { error: { data: { code } } } } as never);
}

const mockSave = vi.fn().mockResolvedValue({ updatedAt: new Date(), revision: '6' });
const mockCreate = vi.fn().mockResolvedValue({ sheetId: 'new-id' });
const mockRouterPush = vi.fn();
const mockRouterRefresh = vi.fn();
const mockDelete = vi.fn().mockResolvedValue({ ok: true });
const mockBuilderFetch = vi.fn().mockResolvedValue({ status: 'OK', snapshot: { revision: '5' } });
const mockHistoryList = vi.fn().mockResolvedValue([]);
const mockHistoryRead = vi.fn();
const mockInvalidate = vi.fn().mockResolvedValue(undefined);
// builder-client.tsx は trpc.sheet.*.useMutation().mutateAsync(...) と
// trpc.sheet.list.useQuery(undefined, { initialData }) / trpc.useUtils() を呼ぶため、
// フックが最小限の形を返すようモックする。useQuery は initialData をそのまま返せば十分
// （このテストでは一覧の再取得タイミングそのものは検証しない）。
vi.mock('@/lib/trpc-client', () => ({
  trpc: {
    sheet: {
      history: { restore: { useMutation: () => ({ mutateAsync: vi.fn() }) } },
      save: { useMutation: () => ({ mutateAsync: mockSave }) },
      create: { useMutation: () => ({ mutateAsync: mockCreate }) },
      delete: { useMutation: () => ({ mutateAsync: mockDelete }) },
      list: { useQuery: (_input: unknown, opts: { initialData: unknown }) => ({ data: opts.initialData }) },
    },
    useUtils: () => ({
      sheet: {
        list: { invalidate: mockInvalidate },
        builderState: { fetch: mockBuilderFetch },
        history: {
          list: { fetch: mockHistoryList },
          read: { fetch: mockHistoryRead },
          previewRestore: { fetch: vi.fn() },
        },
      },
    }),
  },
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush, refresh: mockRouterRefresh }),
  // MarkdownContent が見出しリンクをページ内 hash 化するのに使う。jsdom では固定値で足りる
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
// テーマ Provider なしで BuilderClient 単体を描画できるようにモック（ダークトグルが useThemeMode を使う）
vi.mock('@/context/theme-context', () => ({ useThemeMode: () => ({ mode: 'light', toggleTheme: vi.fn() }) }));

// markdown ブロック配列から初期 Block[] を作るヘルパ。
const mdBlocks = (markdowns: string[]): Block[] =>
  markdowns.map((markdown, order) => ({ id: `block-${order}`, type: 'markdown', order, data: { markdown } }));

const defaultSheet = { id: 'sheet-1', title: 'テストシート', updatedAt: new Date() };
const defaultProps = { sheets: [defaultSheet], activeSheetId: 'sheet-1', initialRevision: '5' };

describe('BuilderClient', () => {
  beforeEach(() => vi.clearAllMocks());
  // 保存の失敗を固定する試験が実装を残さないよう、毎回既定の成功応答へ戻す（自動保存が先に Once を消費しても揺れない）。
  afterEach(() => mockSave.mockResolvedValue({ updatedAt: new Date(), revision: '6' }));

  it('debounce前のプレビュー開始・再フォーカス・再オープンは最新スキルを送り旧本文に戻さない', () => {
    vi.useFakeTimers();
    const messages: { title: string; content: string; sequence: number }[] = [];
    class Channel {
      postMessage(payload: (typeof messages)[number]) {
        messages.push(payload);
      }
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', Channel);
    const popup = { closed: false, focus: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const view = render(
      <BuilderClient
        initialBlocks={[
          {
            id: 'skills-1',
            type: 'skills',
            order: 0,
            data: { category: '言語', skills: [{ name: '旧スキル', years: 0, level: '' }] },
          },
        ]}
        initialTitle="旧タイトル"
        {...defaultProps}
      />,
    );
    try {
      // 次のheartbeat直前で編集し、debounceより先に送信される条件も再現する。
      act(() => vi.advanceTimersByTime(3999));
      for (const [index, name] of ['Playwright', '最新フォーカス本文', '最新再オープン本文'].entries()) {
        if (index === 2) popup.closed = true;
        fireEvent.change(screen.getByLabelText('スキル1の名称'), { target: { value: name } });
        fireEvent.change(screen.getByLabelText('タイトル'), { target: { value: '編集済タイトル' } });
        messages.length = 0;
        // 時間を進めず、300msの本文更新前に実際のプレビューボタンを押す。
        fireEvent.click(screen.getByRole('button', { name: 'プレビューを別ウィンドウで開く' }));
        const seed = JSON.parse(localStorage.getItem('builder-preview-payload') ?? 'null');
        expect(seed.title).toBe('編集済タイトル');
        expect(seed.content).toContain(name);
        expect(seed.content).not.toContain('旧スキル');
        expect(messages.length).toBeGreaterThan(0);
        for (const message of messages) {
          expect(message.title).toBe('編集済タイトル');
          expect(message.content).toContain(name);
          expect(message.content).not.toContain('旧スキル');
        }
        expect(open).toHaveBeenCalledTimes(index === 2 ? 2 : 1);
        // debounceとheartbeatが後から発火しても最新本文を保ち、送信自体も止まらない。
        const beforeHeartbeat = messages.length;
        act(() => vi.advanceTimersByTime(4000));
        expect(messages.length).toBeGreaterThan(beforeHeartbeat);
        for (const message of messages) {
          expect(message.title).toBe('編集済タイトル');
          expect(message.content).toContain(name);
          expect(message.content).not.toContain('旧スキル');
        }
      }
      expect(popup.focus).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
      open.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      localStorage.removeItem('builder-preview-payload');
    }
  });

  it('編集不能rawの退避Blobは未知field・配列順・巨大版・空行を保持する', async () => {
    const raw: DocumentSnapshot = {
      sheetId: '00000000-0000-4000-8000-000000000001',
      title: '原文',
      revision: '9007199254740993',
      blocks: [
        {
          id: '00000000-0000-4000-8000-000000000002',
          type: 'future',
          order: 0,
          data: { unknown: [null, '  原文\n\n', { nested: false }], blank: '' },
        },
      ],
      validation: { editable: false, issues: [{ blockId: 'block', path: 'data.unknown', code: 'UNKNOWN_FIELD' }] },
    };
    let downloaded!: Blob;
    const createObjectURL = vi.fn((blob: Blob) => {
      downloaded = blob;
      return 'blob:private-test';
    });
    const NativeURL = URL;
    vi.stubGlobal(
      'URL',
      class extends NativeURL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = vi.fn();
      },
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      render(
        <BuilderClient
          initialBlocks={[]}
          initialTitle={raw.title}
          {...defaultProps}
          activeSheetId={raw.sheetId}
          initialRevision={raw.revision}
          loadFailure="uneditable"
          rawSnapshot={raw}
        />,
      );
      expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'テキスト' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '原文JSONを退避' }));
      expect(downloaded.type).toBe('application/json');
      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsText(downloaded);
      });
      expect(JSON.parse(text)).toEqual(raw);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:private-test');
      expect(click).toHaveBeenCalledOnce();
      expect(mockSave).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('作成の応答喪失後も同じ操作UUIDとブロックUUIDで再試行する', async () => {
    const user = userEvent.setup();
    mockCreate.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ sheetId: 'new-id' });
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: /^シートを切り替える:/ }));
    await user.click(screen.getByRole('button', { name: '新しいシートを作る…' }));
    const dialog = screen.getByRole('dialog', { name: '新規シートを作成' });
    const titleInput = within(dialog).getByRole('textbox', { name: 'タイトル' });
    await user.clear(titleInput);
    await user.type(titleInput, '再試行する合成シート');
    const template = within(dialog).getByDisplayValue('console-dashboard');
    await user.click(template);
    await user.click(await within(dialog).findByRole('button', { name: '作成' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('入力内容は保持しています');
    expect(titleInput).toHaveValue('再試行する合成シート');
    expect(template).toBeChecked();
    await user.click(await within(dialog).findByRole('button', { name: '作成' }));
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockCreate.mock.calls[1][0]).toEqual(mockCreate.mock.calls[0][0]);
    expect(mockCreate.mock.calls[0][0].sheetId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each(['create', 'delete'] as const)('離脱後の%s応答で遷移しない', async (operation) => {
    const user = userEvent.setup();
    let finish!: (value: { sheetId: string }) => void;
    const mutation = operation === 'create' ? mockCreate : mockDelete;
    mutation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    {
      const view = render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
      if (operation === 'create') {
        await user.click(screen.getByRole('button', { name: /^シートを切り替える:/ }));
        await user.click(screen.getByRole('button', { name: '新しいシートを作る…' }));
        await user.click(screen.getByRole('button', { name: '作成' }));
      } else {
        await user.click(screen.getByRole('button', { name: /^シートを切り替える:/ }));
        await user.click(screen.getByRole('button', { name: '「テストシート」を削除' }));
        await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '削除する' }));
      }
      expect(mutation).toHaveBeenCalledOnce();
      view.unmount();
      await act(async () => {
        finish({ sheetId: 'new-id' });
      });
      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(mockRouterRefresh).not.toHaveBeenCalled();
    }
  });

  it('最後のシートも画面が保持する版で削除する', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} initialRevision="0" />);
    await user.click(screen.getByRole('button', { name: /^シートを切り替える:/ }));
    const remove = screen.getByRole('button', { name: /テストシート.*削除|削除.*テストシート/ });
    await user.click(remove);
    expect(mockDelete).not.toHaveBeenCalled();
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '削除する' }));
    expect(mockDelete).toHaveBeenCalledWith({ sheetId: defaultProps.activeSheetId, expectedRevision: '0' });
  });

  it('安全整数範囲を超える版を数値変換せず保存する', async () => {
    const user = userEvent.setup();
    mockSave.mockResolvedValueOnce({ revision: '9007199254740994' });
    render(
      <BuilderClient
        initialBlocks={mdBlocks(['原文'])}
        initialTitle="t"
        {...defaultProps}
        initialRevision="9007199254740993"
      />,
    );
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: '9007199254740993' }));
  });

  it('初期 markdown ブロックがテキストエリアとして表示される', () => {
    render(<BuilderClient initialBlocks={mdBlocks(['## A', '## B'])} initialTitle="t" {...defaultProps} />);
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('## A');
    fireEvent.click(screen.getByRole('button', { name: 'テキスト: ## B' }));
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('## B');
    fireEvent.click(screen.getByRole('button', { name: 'テキスト: ## A' }));
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('## A');
  });

  it('「テキスト」で空ブロックが増える', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: 'ブロックを追加' }));
    await user.click(screen.getAllByRole('button', { name: 'テキスト' })[0]);
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'テキスト: ## A' }));
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('## A');
  });

  it('削除ボタンでブロックが減る', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A', '## B'])} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getAllByLabelText('ブロックを削除')[0]);
    const areas = screen.getAllByPlaceholderText('Markdown を入力...') as HTMLTextAreaElement[];
    expect(areas).toHaveLength(1);
    expect(areas[0].value).toBe('## B');
  });

  it('保存ボタンで {title, blocks, sheetId} が保存 mutation に渡る', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="マイシート" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'マイシート',
        blocks: [{ id: expect.any(String), order: expect.any(Number), type: 'markdown', data: { markdown: '## A' } }],
        sheetId: 'sheet-1',
      }),
    );
  });

  it('空の手動保存は取消で原稿を保ち、承諾したときだけ期待版で送る', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: /保存/ }));
    let confirmation = await screen.findByRole('alertdialog');
    expect(mockSave).not.toHaveBeenCalled();
    await user.click(within(confirmation).getByRole('button', { name: 'やめる' }));
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('');
    expect(mockSave).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /保存/ }));
    confirmation = await screen.findByRole('alertdialog');
    await user.click(within(confirmation).getByRole('button', { name: '空のまま保存' }));
    expect(mockSave).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sheetId: 'sheet-1',
        expectedRevision: '5',
        blocks: [{ id: 'block-0', type: 'markdown', order: 0, data: { markdown: '' } }],
      }),
    );
  });

  it('手動保存の競合は確認を出し、あとでを選ぶと原稿と競合状態を保つ', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValueOnce(trpcClientError('CONFLICT'));
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: /保存/ }));
    const confirmation = await screen.findByRole('alertdialog');
    await user.click(within(confirmation).getByRole('button', { name: 'あとで' }));
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('## A');
    expect(screen.getByText('競合 — 再読み込みが必要')).toBeInTheDocument();
    expect(mockSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedRevision: '5' }));
    expect(mockRouterRefresh).not.toHaveBeenCalled();
  });

  it('履歴前の保存確認を取り消すと原稿を保持して保存も履歴取得もしない', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '履歴前の下書き' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '編集に戻る' }));
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('履歴前の下書き');
    expect(screen.queryByRole('region', { name: '版の履歴' })).not.toBeInTheDocument();
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockHistoryList).not.toHaveBeenCalled();
  });

  it('履歴前のCAS保存応答を待ち、成功後だけ履歴を開く', async () => {
    const user = userEvent.setup();
    let complete: (value: { revision: string }) => void = () => {
      throw new Error('未開始');
    };
    mockSave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '履歴前の下書き' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    expect(mockSave).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sheetId: 'sheet-1',
        expectedRevision: '5',
        blocks: [{ id: 'block-0', type: 'markdown', order: 0, data: { markdown: '履歴前の下書き' } }],
      }),
    );
    expect(mockHistoryList).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: '版の履歴' })).not.toBeInTheDocument();
    await act(async () => {
      complete({ revision: '6' });
    });
    expect(await screen.findByRole('region', { name: '版の履歴' })).toBeInTheDocument();
    await waitFor(() => expect(mockHistoryList).toHaveBeenCalled());
  });

  it('履歴前の保存失敗は原稿を保持し、同じID・期待版・内容で再試行できる', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValueOnce(new Error('合成ネットワーク障害')).mockResolvedValueOnce({ revision: '6' });
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '再試行の下書き' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    const retry = await screen.findByRole('button', { name: 'もう一度保存して開く' });
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('再試行の下書き');
    expect(mockHistoryList).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: '版の履歴' })).not.toBeInTheDocument();
    await user.click(retry);
    expect(await screen.findByRole('region', { name: '版の履歴' })).toBeInTheDocument();
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(mockSave.mock.calls[1][0]).toEqual(mockSave.mock.calls[0][0]);
    expect(mockSave.mock.calls[1][0].expectedRevision).toBe('5');
  });

  it('履歴前の保存が競合で失敗したら、同じ確認を往復させず理由を出して編集に戻る', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValue(trpcClientError('CONFLICT'));
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '競合する下書き' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    const conflict = await screen.findByRole('alertdialog');
    expect(within(conflict).getByText('このシートはほかの画面で更新されています。')).toBeInTheDocument();
    await user.click(within(conflict).getByRole('button', { name: 'あとで' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'もう一度保存して開く' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '版の履歴' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('競合する下書き');
  });

  it('履歴前の保存が入力エラーなら、繰り返さず理由を出し、編集に戻れる', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValue(trpcClientError('BAD_REQUEST'));
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '直らない下書き' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    const reason = await screen.findByRole('alertdialog');
    expect(within(reason).getByText('未保存の変更を保存できません。')).toBeInTheDocument();
    expect(within(reason).getByText(/このまま履歴を開くと、未保存の変更は失われます。/)).toBeInTheDocument();
    expect(within(reason).getByText(/入力内容に、保存できない箇所があります/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'もう一度保存して開く' })).not.toBeInTheDocument();
    // 変更が失われる操作なので、確認ボタンは danger（破壊的な見た目）で出す。枠は板どおり 60%。
    const discardButton = within(reason).getByRole('button', { name: '変更を捨てて履歴を開く' });
    expect(discardButton).toHaveClass('border-destructive/60', 'text-destructive');
    expect(within(reason).getByRole('button', { name: '編集に戻る' })).not.toHaveClass('text-destructive');
    await user.click(within(reason).getByRole('button', { name: '編集に戻る' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('region', { name: '版の履歴' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('直らない下書き');
  });

  it('履歴前の入力エラーで「変更を捨てて履歴を開く」を選ぶと履歴が開く', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValue(trpcClientError('BAD_REQUEST'));
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '捨てる下書き' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '変更を捨てて履歴を開く' }),
    );
    expect(await screen.findByRole('region', { name: '版の履歴' })).toBeInTheDocument();
    // 下書きを捨てて保存済みに戻っているので、復元は止められていない。
    expect(screen.queryByText(/未保存の入力があります/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '編集画面へ' }));
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('原文');
  });

  it('履歴前の保存が NOT_FOUND でも確認を往復させず、理由を出して編集に戻る', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValue(trpcClientError('NOT_FOUND'));
    render(<BuilderClient initialBlocks={mdBlocks(['原文'])} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '行き先の無い下書き' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'もう一度保存して開く' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('行き先の無い下書き');
  });

  it('捨てて履歴を開いた後は、未保存の案件ブロックの選択が残らず、再入力で復活もしない', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValue(trpcClientError('BAD_REQUEST'));
    render(<BuilderClient initialBlocks={mdBlocks(['既存本文'])} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: '＋ 会社' }));
    fireEvent.change(screen.getByLabelText('会社名'), { target: { value: '未保存の会社' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '変更を捨てて履歴を開く' }),
    );
    await user.click(await screen.findByRole('button', { name: '編集画面へ' }));
    expect(screen.queryByDisplayValue('未保存の会社')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '＋ 会社' }));
    fireEvent.change(screen.getByLabelText('会社名'), { target: { value: '入れ直した会社' } });
    mockSave.mockResolvedValue({ revision: '6' });
    await user.click(screen.getByRole('button', { name: '保存' }));
    const saved = mockSave.mock.calls.at(-1)?.[0].blocks;
    const projects = saved.filter((b: Block) => b.type === 'project');
    expect(projects).toHaveLength(1);
    expect(projects[0].data.companies).toHaveLength(1);
    expect(projects[0].data.companies[0]).toMatchObject({ name: '入れ直した会社' });
  });

  it('捨てて履歴を開いた後、保存済みに案件があるのに未保存の案件を選んでいた場合は、保存済みの案件を選び直す', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValue(trpcClientError('BAD_REQUEST'));
    render(
      <BuilderClient
        initialTitle="t"
        {...defaultProps}
        initialBlocks={[
          {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            type: 'project',
            order: 0,
            data: {
              companies: [{ id: 'c1', name: '保存済みの会社', kind: '', period: '', note: '' }],
              items: [],
            },
          },
          { id: 'block-1', type: 'markdown', order: 1, data: { markdown: '補足' } },
        ]}
      />,
    );
    // 補足ブロックを選んで案件ブロックを足し、足した案件ブロックに入力する（選択中の案件が未保存になる）。
    await user.click(screen.getByRole('button', { name: 'テキスト: 補足' }));
    await user.click(screen.getByRole('button', { name: 'ブロックを追加' }));
    await user.click(screen.getAllByRole('button', { name: '案件' })[0]);
    await user.click(screen.getByRole('button', { name: '＋ 会社' }));
    fireEvent.change(screen.getByLabelText('会社名'), { target: { value: '未保存の会社' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '変更を捨てて履歴を開く' }),
    );
    await user.click(await screen.findByRole('button', { name: '編集画面へ' }));
    expect(screen.queryByDisplayValue('未保存の会社')).not.toBeInTheDocument();
    // 選択案件が保存済みの案件に戻っているので、編集欄は保存済みの会社を出す。
    expect(screen.getByLabelText('会社名')).toHaveValue('保存済みの会社');
  });

  it('捨てて履歴を開いた後は、捨てたブロックの「削除を取り消す」が残らない', async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValue(trpcClientError('BAD_REQUEST'));
    render(<BuilderClient initialBlocks={mdBlocks(['既存本文'])} initialTitle="t" {...defaultProps} />);
    // 未保存のテキストブロックを足して削除すると「削除を取り消す」が出る。その後も未保存の編集が残る状態にする。
    await user.click(screen.getByRole('button', { name: 'ブロックを追加' }));
    await user.click(screen.getAllByRole('button', { name: 'テキスト' })[0]);
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '未保存のブロック' } });
    await user.click(screen.getByLabelText('ブロックを削除'));
    expect(screen.getByRole('button', { name: '削除を取り消す' })).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '捨てる編集' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '変更を捨てて履歴を開く' }),
    );
    await user.click(await screen.findByRole('button', { name: '編集画面へ' }));
    expect(screen.queryByRole('button', { name: '削除を取り消す' })).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('未保存のブロック')).not.toBeInTheDocument();
  });

  it('プロフィールの項目名が空のまま履歴を開こうとすると、S-11b の確認が出る（往復なし）', async () => {
    const user = userEvent.setup();
    const profileBlock: Block[] = [
      {
        id: 'profile-1',
        type: 'profile',
        order: 0,
        data: { name: 'テスト太郎', title: 'エンジニア', pr: '', strengths: [], meta: {} },
      },
    ];
    render(<BuilderClient initialBlocks={profileBlock} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: '項目を追加' }));
    await user.type(screen.getByLabelText('値'), 'A型');
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    // 板 S-11b: 題名・本文・ボタンが出る。「保存して履歴を開く」の確認は挟まない（保存できないので）。
    const reason = await screen.findByRole('alertdialog');
    expect(within(reason).getByText('未保存の変更を保存できません。')).toBeInTheDocument();
    expect(within(reason).getByText(/プロフィールに、項目名が空の行があります。/)).toBeInTheDocument();
    expect(within(reason).getByText(/このまま履歴を開くと、未保存の変更は失われます。/)).toBeInTheDocument();
    expect(within(reason).getByRole('button', { name: '変更を捨てて履歴を開く' })).toBeInTheDocument();
    expect(within(reason).getByRole('button', { name: '編集に戻る' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存して履歴を開く' })).not.toBeInTheDocument();
    expect(mockSave).not.toHaveBeenCalled();
    await user.click(within(reason).getByRole('button', { name: '編集に戻る' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('region', { name: '版の履歴' })).not.toBeInTheDocument();
    // 戻ると下書き（空ラベルの行）は残る。
    expect(screen.getByLabelText('値')).toHaveValue('A型');
  });

  it('S-11b で「変更を捨てて履歴を開く」を選ぶと、プロフィールの下書きも保存済みに戻り履歴が開く', async () => {
    const user = userEvent.setup();
    const profileBlock: Block[] = [
      {
        id: 'profile-1',
        type: 'profile',
        order: 0,
        data: { name: 'テスト太郎', title: 'エンジニア', pr: '', strengths: [], meta: {} },
      },
    ];
    render(<BuilderClient initialBlocks={profileBlock} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: '項目を追加' }));
    await user.type(screen.getByLabelText('値'), 'A型');
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '変更を捨てて履歴を開く' }),
    );
    expect(await screen.findByRole('region', { name: '版の履歴' })).toBeInTheDocument();
    // 下書きを捨てて保存済みに戻っているので、復元は止められていない。
    expect(screen.queryByText(/未保存の入力があります/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '編集画面へ' }));
    // 編集中エディタのローカルな空ラベル行も消え、保存済み（その他の項目なし）に戻る。
    expect(screen.queryByLabelText('値')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'この項目を削除' })).not.toBeInTheDocument();
  });

  it('項目名の重複だけの未確定では、従来の案内のまま（S-11b は出さない）', async () => {
    const user = userEvent.setup();
    const profileBlock: Block[] = [
      {
        id: 'profile-1',
        type: 'profile',
        order: 0,
        data: { name: 'テスト太郎', title: 'エンジニア', pr: '', strengths: [], meta: {} },
      },
    ];
    render(<BuilderClient initialBlocks={profileBlock} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: '項目を追加' }));
    // 「年齢」は既知項目の予約ラベルなので、任意項目のラベルに使うと衝突になる。
    await user.type(screen.getByLabelText('項目名'), '年齢');
    // 固定項目側にも aria-label「年齢」の入力があるので、任意行側（末尾）を選ぶ。
    const valueInput = screen.getAllByLabelText('年齢').at(-1);
    if (!valueInput) throw new Error('任意項目の値入力欄がありません');
    await user.type(valueInput, '30');
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('region', { name: '版の履歴' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('項目名')).toHaveAttribute('aria-invalid', 'true');
  });

  it('期間投影の不一致（クライアント側検証）で履歴前の保存が止まった時も、往復せず理由を出す', async () => {
    const user = userEvent.setup();
    render(
      <BuilderClient
        initialTitle="期間検証"
        {...defaultProps}
        initialBlocks={[
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            type: 'project',
            order: 0,
            data: {
              companies: [{ id: 'c1', name: '検証会社', kind: '', period: '', note: '' }],
              items: [
                {
                  id: 'p1',
                  companyId: 'c1',
                  title: '案件',
                  scope: '',
                  period: '2026.08 — ',
                  ongoing: true,
                  role: '',
                  team: '',
                  tech: { lang: [], fw: [], db: [], infra: [], tools: [], collab: [] },
                  process: [],
                  duties: '',
                  acquired: '',
                  comment: '',
                },
              ],
            },
          },
        ]}
      />,
    );
    fireEvent.change(screen.getByLabelText('タイトル'), { target: { value: '期間不一致の下書き' } });
    await user.click(screen.getByRole('button', { name: '版の履歴を開く' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '保存して履歴を開く' }),
    );
    const reason = await screen.findByRole('alertdialog');
    expect(within(reason).getByText('未保存の変更を保存できません。')).toBeInTheDocument();
    expect(within(reason).getByText(/案件の期間の入力に、保存できないものがあります/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'もう一度保存して開く' })).not.toBeInTheDocument();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('期間投影が不一致の下書きを保存APIへ送信しない', async () => {
    const user = userEvent.setup();
    render(
      <BuilderClient
        initialTitle="期間検証"
        {...defaultProps}
        initialBlocks={[
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            type: 'project',
            order: 0,
            data: {
              companies: [{ id: 'c1', name: '検証会社', kind: '', period: '', note: '' }],
              items: [
                {
                  id: 'p1',
                  companyId: 'c1',
                  title: '案件',
                  scope: '',
                  period: '2026.08 — ',
                  ongoing: true,
                  role: '',
                  team: '',
                  tech: { lang: [], fw: [], db: [], infra: [], tools: [], collab: [] },
                  process: [],
                  duties: '',
                  acquired: '',
                  comment: '',
                },
              ],
            },
          },
        ]}
      />,
    );
    expect(screen.getByTestId('input-issues')).toHaveClass('text-danger');
    expect(screen.getByTestId('input-issues')).toHaveTextContent('保存を止めています：1か所');
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockSave).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.change(screen.getByLabelText('タイトル'), { target: { value: '下書きの新タイトル' } });
      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      expect(mockSave).not.toHaveBeenCalled();
      expect(screen.getByLabelText('タイトル')).toHaveValue('下書きの新タイトル');
      await act(async () => {
        vi.advanceTimersByTime(10000);
      });
      expect(mockSave).not.toHaveBeenCalled();
      // 初期選択の案件を直接編集する（旧tab遷移は不要）。
      fireEvent.click(screen.getByRole('checkbox', { name: '継続中' }));
      fireEvent.change(screen.getByLabelText('終了月', { selector: 'input' }), { target: { value: '2026-09' } });
      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      expect(mockSave).toHaveBeenCalledTimes(1);
      expect(mockSave.mock.calls[0][0].blocks[0].data.items[0]).toMatchObject({
        period: '2026.08 — 2026.09',
        periodStart: '2026-08',
        periodEnd: '2026-09',
        ongoing: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('複数 project ブロックの文書で案件編集しても2件目のブロックに複写されない（#353）', async () => {
    const user = userEvent.setup();
    const tech = { lang: [], fw: [], db: [], infra: [], tools: [], collab: [] };
    const projectItem = (id: string, companyId: string, title: string) => ({
      id,
      companyId,
      title,
      scope: '',
      period: '2024.01 — 2024.12',
      role: '',
      team: '',
      tech,
      process: [],
      duties: '',
      acquired: '',
      comment: '',
    });
    render(
      <BuilderClient
        initialTitle="t"
        {...defaultProps}
        initialBlocks={[
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            type: 'project',
            order: 0,
            data: {
              companies: [{ id: 'c1', name: 'A社', kind: '', period: '', note: '' }],
              items: [projectItem('p1', 'c1', '案件A')],
            },
          },
          {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            type: 'project',
            order: 1,
            data: {
              companies: [{ id: 'c2', name: 'B社', kind: '', period: '', note: '' }],
              items: [projectItem('p2', 'c2', '案件B')],
            },
          },
        ]}
      />,
    );
    // 先頭ブロックの案件だけを編集する
    // 初期選択の案件を直接編集する（旧tab遷移は不要）。
    fireEvent.change(screen.getByLabelText('案件タイトル'), { target: { value: '案件A改' } });
    await user.click(screen.getByRole('button', { name: /保存/ }));
    const blocks = mockSave.mock.calls[0][0].blocks;
    expect(blocks.filter((b: { type: string }) => b.type === 'project')).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: 'project', data: { items: [{ title: '案件A改' }] } });
    // 旧実装は全 project ブロックへ同じ data を複写し、案件B が消えていた
    expect(blocks[1]).toMatchObject({
      type: 'project',
      data: { companies: [{ name: 'B社' }], items: [{ title: '案件B' }] },
    });
  });

  it('選択した2件目のprojectだけを書き換え、1件目と順序・IDを保持する', async () => {
    const user = userEvent.setup();
    const blocks: Block[] = ['a', 'b'].map((id, order) => ({
      id: `project-${id}`,
      type: 'project',
      order,
      data: {
        companies: [{ id: `company-${id}`, name: `合成会社${id}`, kind: '', period: '', note: '' }],
        items: [
          {
            id: `item-${id}`,
            companyId: `company-${id}`,
            title: `合成案件${id}`,
            scope: '',
            period: '2024.01 — 2024.12',
            role: '',
            team: '',
            tech: { lang: [], fw: [], db: [], infra: [], tools: [], collab: [] },
            process: [],
            duties: '',
            acquired: '',
            comment: '',
          },
        ],
      },
    }));
    render(<BuilderClient initialTitle="複数案件" initialBlocks={blocks} {...defaultProps} />);
    const selectors = screen.getAllByRole('button', { name: '経歴（案件）: 経歴（案件）' });
    expect(selectors).toHaveLength(2);
    await user.click(selectors[1]);
    expect(screen.getByLabelText('案件タイトル')).toHaveValue('合成案件b');
    fireEvent.change(screen.getByLabelText('案件タイトル'), { target: { value: '2件目のみ更新' } });
    await user.click(screen.getByRole('button', { name: '保存' }));
    const saved = mockSave.mock.calls[0][0].blocks;
    expect(saved).toHaveLength(2);
    expect(saved.map((b: Block) => b.id)).toEqual(['project-a', 'project-b']);
    expect(saved[0].data).toEqual(blocks[0].data);
    expect(saved[1].data.items[0]).toMatchObject({ id: 'item-b', title: '2件目のみ更新' });
    await user.click(screen.getAllByRole('button', { name: '経歴（案件）: 経歴（案件）' })[0]);
    expect(screen.getByLabelText('案件タイトル')).toHaveValue('合成案件a');
  });

  it('最初の会社追加後の連続編集でprojectを重複作成せず、選択会社と原稿を保持する', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['既存本文'])} initialTitle="初回案件" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: '＋ 会社' }));
    fireEvent.change(screen.getByLabelText('会社名'), { target: { value: '合成会社' } });
    fireEvent.change(screen.getByLabelText('会社の説明'), { target: { value: '連続入力の説明' } });
    await user.click(screen.getByRole('button', { name: '＋ 案件を追加' }));
    fireEvent.change(screen.getByLabelText('案件タイトル'), { target: { value: '初回の案件' } });
    fireEvent.change(screen.getByLabelText('案件タイトル'), { target: { value: '連続編集後の案件' } });
    await user.click(screen.getByRole('button', { name: '保存' }));
    const saved = mockSave.mock.calls[0][0].blocks;
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ type: 'markdown', data: { markdown: '既存本文' } });
    const projects = saved.filter((b: Block) => b.type === 'project');
    expect(projects).toHaveLength(1);
    expect(projects[0].data.companies).toHaveLength(1);
    expect(projects[0].data.companies[0]).toMatchObject({ name: '合成会社', note: '連続入力の説明' });
    expect(projects[0].data.items).toHaveLength(1);
    expect(projects[0].data.items[0].title).toBe('連続編集後の案件');
  });

  it('文書IDがないビルダーは保存から暗黙作成しない', async () => {
    const user = userEvent.setup();
    render(
      <BuilderClient
        initialBlocks={mdBlocks(['## A'])}
        initialTitle="マイシート"
        sheets={[]}
        activeSheetId=""
        initialRevision="0"
      />,
    );
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockSave).not.toHaveBeenCalled();
  });

  // R01: 版は本文と同じスナップショット（initialRevision）から取り、保存の期待版として送る。
  // 以前は別読取の一覧 updatedAt を使っていたため、本文と版がずれる設計だった。
  it('initialRevision が保存 mutation の expectedRevision として渡る（R01）', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="マイシート" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: '5' }));
  });

  it('保存応答の新版で次の保存の期待版が更新される（遅延した古い応答で版が戻らない、R01）', async () => {
    const user = userEvent.setup();
    mockSave.mockResolvedValueOnce({ updatedAt: new Date(), revision: '6' });
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="マイシート" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: /保存/ }));
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockSave).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: '6' }));
  });

  // 「新規シート」経由の router.push は key={activeSheetId} の再マウントで編集中 state を
  // 破棄する（シート切替・閲覧へリンクと同じ SPA 内遷移）。CodeRabbit 指摘: 未保存ガードが
  // 作成導線だけ抜けていた（Major/データ消失）ため、confirmDiscardChanges() 経由になったことを検証する。
  it('未保存の変更がある状態で「新規シート」を押すと確認ダイアログを挟み、拒否時は作成ダイアログを開かない', async () => {
    // 操作に実時間で 600ms 以上かかっても、自動保存前の未保存ガードを検証する。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const view = render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    try {
      fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '## A!' } });
      fireEvent.click(screen.getByRole('button', { name: /^シートを切り替える:/ }));
      fireEvent.click(screen.getByRole('button', { name: '新しいシートを作る…' }));
      expect(mockSave).not.toHaveBeenCalled();
      const confirmation = screen.getByRole('alertdialog');
      expect(within(confirmation).getByRole('button', { name: '編集に戻る' })).toHaveFocus();
      await act(async () => {
        fireEvent.click(within(confirmation).getByRole('button', { name: '編集に戻る' }));
      });
      expect(screen.queryByText('新規シートを作成')).not.toBeInTheDocument();
      expect(screen.getByPlaceholderText('Markdown を入力...')).toHaveValue('## A!');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('未保存の変更があっても確認ダイアログを承諾すれば「新規シート」の作成ダイアログが開く', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const view = render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    try {
      fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value: '## A!' } });
      fireEvent.click(screen.getByRole('button', { name: /^シートを切り替える:/ }));
      fireEvent.click(screen.getByRole('button', { name: '新しいシートを作る…' }));
      expect(mockSave).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '変更を捨てて移動' }));
      });
      expect(screen.getByText('新規シートを作成')).toBeInTheDocument();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('未保存の変更が無ければ確認ダイアログを挟まず「新規シート」の作成ダイアログが開く', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: /^シートを切り替える:/ }));
    await user.click(screen.getByRole('button', { name: '新しいシートを作る…' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByText('新規シートを作成')).toBeInTheDocument();
  });

  // プレビューは別ウィンドウに分離済み（builder-client 内には描画しない）ため、
  // 連結ロジック（assembleMarkdown）は blockToItem 経由で直接ユニットテストする。
  it('隣接 markdown ブロック同士は単一改行(\\n)で結合される', () => {
    // サーバ側 blocksToMarkdown と同じく markdown 分割のラウンドトリップ無損失性を保つ。
    const raw = assembleMarkdown(mdBlocks(['## A', '## B']).map(blockToItem));
    expect(raw).toBe('## A\n## B');
  });

  it('sparse 配列（途中に undefined 要素）でも実際の直前ブロック基準で結合される', () => {
    // items[i - 1] の位置参照だと sparse 配列で直前の undefined 穴を挟んだ際に
    // 実際にレンダリングされた直前ブロックを見失う不具合があった（レビュー指摘）。
    const items = [
      { id: 'markdown-0', type: 'markdown', markdown: '前のブロック。' },
      undefined,
      { id: 'markdown-1', type: 'markdown', markdown: '次のブロック。' },
    ] as unknown as EditorItem[];
    expect(assembleMarkdown(items)).toBe('前のブロック。\n次のブロック。');
  });

  it('markdown と非 markdown の隣接は空行(\\n\\n)で結合される（GFM テーブル認識の回帰テスト）', () => {
    // 単一改行(\n)だと GFM テーブルが直前の段落に lazy continuation として飲み込まれ、
    // テーブル区切り行 (:---:) がそのまま生テキストとして表示される不具合があった
    // （builder-client.tsx の assembleMarkdown 参照）。
    const blocks: Block[] = [
      { id: 'markdown-1', type: 'markdown', order: 0, data: { markdown: '## A' } },
      {
        id: 'table-1',
        type: 'table',
        order: 1,
        data: { columns: [{ label: '項目', align: 'left' }], rows: [['内容']] },
      },
    ];
    const raw = assembleMarkdown(blocks.map(blockToItem));
    expect(raw).toBe('## A\n\n| 項目 |\n| :--- |\n| 内容 |');
  });

  it('markdown ブロック同士でも 2 本目が GFM テーブルで始まる場合は空行(\\n\\n)で結合される', () => {
    // 生 markdown ブロックとして貼られたテーブル（type=markdown だが先頭がテーブル行）は、
    // 単一改行だと直前段落へ lazy continuation として飲み込まれる。共有 blockJoinSeparator
    // で先頭テーブル行を検出し \n\n 区切りにする（サーバ blocksToMarkdown と対称）。
    const blocks: Block[] = [
      { id: 'markdown-0', type: 'markdown', order: 0, data: { markdown: '経歴の概要テキスト。' } },
      {
        id: 'markdown-1',
        type: 'markdown',
        order: 1,
        data: { markdown: '| 言語 | 経験 |\n| :--- | :--- |\n| TS | 3年 |' },
      },
    ];
    const raw = assembleMarkdown(blocks.map(blockToItem));
    expect(raw).toBe('経歴の概要テキスト。\n\n| 言語 | 経験 |\n| :--- | :--- |\n| TS | 3年 |');
  });

  it('推しモードはすべての skills 表で推し列を維持する', () => {
    const items: EditorItem[] = [
      {
        id: 'skills-1',
        type: 'skills',
        category: 'フロントエンド',
        skills: [{ name: 'React', years: 3, level: '実務経験あり', featured: true }],
      },
      { id: 'skills-2', type: 'skills', category: 'その他', skills: [] },
    ];
    const raw = assembleMarkdown(items);
    expect(raw.match(/\| スキル \| 経験年数 \| 習熟度 \| 推し \|/g)).toHaveLength(2);
  });

  it('「テーブル」追加→セル入力が table ブロックとして保存 payload に入る', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={[]} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: 'ブロックを追加' }));
    await user.click(screen.getAllByRole('button', { name: 'テーブル' })[0]);
    // 既定テーブル: 2 列（項目/内容）＋空 1 行。1 行 1 列にセル入力する。
    await user.type(screen.getByLabelText('1行1列'), 'PHP');
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 't',
        sheetId: 'sheet-1',
        blocks: [
          {
            id: expect.any(String),
            order: 0,
            type: 'table',
            data: {
              columns: [
                { label: '項目', align: 'left' },
                { label: '内容', align: 'left' },
              ],
              rows: [['PHP', '']],
            },
          },
        ],
      }),
    );
  });

  it('シート切替（key={activeSheetId} での再マウント）で内容とタイトルが新シートの値にリセットされる', () => {
    // page.tsx は router.push('/builder?sheet=X') による同一ルート遷移で
    // <BuilderClient key={activeSheetId} .../> を再レンダーする。key が
    // activeSheetId 込みでないと state が前シートの値のまま残り、保存時に
    // 別シートを誤った内容で上書きするバグが再発する（page.tsx 参照）。
    const sheetA = { id: 'sheet-a', title: 'シートA', updatedAt: new Date() };
    const sheetB = { id: 'sheet-b', title: 'シートB', updatedAt: new Date() };
    const { rerender } = render(
      <BuilderClient
        key="sheet-a"
        initialBlocks={mdBlocks(['## Aの内容'])}
        initialTitle="シートA"
        sheets={[sheetA, sheetB]}
        activeSheetId="sheet-a"
        initialRevision="1"
      />,
    );
    expect((screen.getByPlaceholderText('Markdown を入力...') as HTMLTextAreaElement).value).toBe('## Aの内容');
    expect(screen.getByLabelText('タイトル')).toHaveValue('シートA');

    rerender(
      <BuilderClient
        key="sheet-b"
        initialBlocks={mdBlocks(['## Bの内容'])}
        initialTitle="シートB"
        sheets={[sheetA, sheetB]}
        activeSheetId="sheet-b"
        initialRevision="1"
      />,
    );
    expect((screen.getByPlaceholderText('Markdown を入力...') as HTMLTextAreaElement).value).toBe('## Bの内容');
    expect(screen.getByLabelText('タイトル')).toHaveValue('シートB');
  });

  it('スキルブロックのテーブルは overflow-x-auto でラップされる（375px モバイル横スクロール回帰テスト）', () => {
    // ラッパー無しだとテーブルがページ全体を横に押し広げ、/builder が 375px 幅で
    // 横スクロールしてしまう不具合があった（本番実機で scrollWidth 548px > 375px を確認）。
    const skillsBlock: Block[] = [
      {
        id: 'skills-1',
        type: 'skills',
        order: 0,
        data: { category: '言語', skills: [{ name: 'TypeScript', years: 5, level: '実務経験あり' }] },
      },
    ];
    render(<BuilderClient initialBlocks={skillsBlock} initialTitle="t" {...defaultProps} />);
    const table = screen.getByRole('table');
    expect(table.parentElement).toHaveClass('overflow-x-auto');
  });

  it('タイトル入力が保存 payload に反映される', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="旧" {...defaultProps} />);
    const titleInput = screen.getByLabelText('タイトル');
    await user.clear(titleInput);
    await user.type(titleInput, '新タイトル');
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '新タイトル',
        blocks: [{ id: expect.any(String), order: expect.any(Number), type: 'markdown', data: { markdown: '## A' } }],
        sheetId: 'sheet-1',
      }),
    );
  });

  // Codex 指摘の回帰テスト: sheet.list は staleTime: 60s の間 initialData を再利用するため、
  // タイトルを変更して保存してもサイドバーは自動では気づかない。保存成功時にタイトルが
  // 変わっていれば utils.sheet.list.invalidate() でサイドバー表示を追従させる。
  it('タイトルを変更して保存すると sheet.list を invalidate する', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="旧" {...defaultProps} />);
    const titleInput = screen.getByLabelText('タイトル');
    await user.clear(titleInput);
    await user.type(titleInput, '新タイトル');
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockInvalidate).toHaveBeenCalledTimes(1);
  });

  it('タイトルを変えずに保存しても sheet.list は invalidate しない', async () => {
    const user = userEvent.setup();
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="変わらないタイトル" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: /保存/ }));
    expect(mockInvalidate).not.toHaveBeenCalled();
  });

  // chatgpt-codex-connector レビュー指摘: 項目名が空で値だけある行は、ラベル重複と同じ
  // blockedItemIds にまとめられて保存をブロックするが、行単位の aria-invalid・エラー文言は
  // ラベル重複（isConflicting）だけを見ており、この行には何の印も付かず「重複」という
  // 誤った診断だけが画面全体に出ていた。行単位でも実際の理由（未入力）を示すことを確認する。
  it('カスタム項目のラベルが空で値だけある行は、重複メッセージではなく未入力の専用メッセージを表示する', async () => {
    const user = userEvent.setup();
    const profileBlock: Block[] = [
      {
        id: 'profile-1',
        type: 'profile',
        order: 0,
        data: { name: 'テスト太郎', title: 'エンジニア', pr: '', strengths: [], meta: {} },
      },
    ];
    render(<BuilderClient initialBlocks={profileBlock} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: '項目を追加' }));
    await user.type(screen.getByLabelText('値'), 'A型');

    expect(
      screen.getByText('項目名が未入力のため、この項目は保存されません。項目名を入力してください。'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/項目名が他の項目と重複しているため/)).not.toBeInTheDocument();
    expect(screen.getByTestId('input-issues')).toHaveClass('text-danger');
    expect(screen.getByTestId('input-issues')).toHaveTextContent('保存を止めています：1か所');
    expect(screen.getByLabelText('項目名')).toHaveAttribute('aria-invalid', 'true');
  });

  // CodeRabbit レビュー指摘: 通常の `{}` に `meta['__proto__'] = 値` を代入すると、値が
  // 文字列（有効なプロトタイプ値ではない）のため代入が黙って無視され、own property が
  // 作られずラベルごと保存結果から消えていた（実測で確認済み）。ラベルは編集者の自由
  // 入力で `__proto__` を予約語として弾いていないため、通常の入力だけで再現する。
  it('カスタム項目のラベルが __proto__ でも通常のプロパティとして保存される', async () => {
    const user = userEvent.setup();
    const profileBlock: Block[] = [
      {
        id: 'profile-1',
        type: 'profile',
        order: 0,
        data: { name: 'テスト太郎', title: 'エンジニア', pr: '', strengths: [], meta: {} },
      },
    ];
    render(<BuilderClient initialBlocks={profileBlock} initialTitle="t" {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: '項目を追加' }));
    // 自動保存の 600ms デバウンスに結果を依存させない。ここで確かめるのは特殊なラベルの
    // 保存内容だけなので、実時間のタイピング待ちを挟まず同期イベントで入力する
    fireEvent.change(screen.getByLabelText('項目名'), { target: { value: '__proto__' } });
    fireEvent.change(screen.getByPlaceholderText('値'), { target: { value: 'テスト値' } });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
    const profileData = mockSave.mock.calls[0][0].blocks[0].data;
    expect(Object.hasOwn(profileData.meta, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(profileData.meta, '__proto__')?.value).toBe('テスト値');
  });

  describe('隣接アイコンボタンの間隔（#192）', () => {
    // AC は「隣接する 44px ボタンの間隔を 8px 以上」。Tailwind の gap-2 が 8px なので、
    // gap-1（4px）へ戻す回帰をクラス指定で固定する（jsdom は実寸を測れないため）。
    it('テーブル列の揃えボタン群と削除ボタンが gap-2（8px）で並ぶ', () => {
      const blocks: Block[] = [
        {
          id: 'table-1',
          type: 'table',
          order: 0,
          data: { columns: [{ label: '列1', align: 'left' }], rows: [['a']] },
        },
      ];
      render(<BuilderClient initialBlocks={blocks} initialTitle="t" {...defaultProps} />);
      const alignButton = screen.getByRole('button', { name: '列1を左揃え' });
      const group = alignButton.parentElement as HTMLElement;
      expect(group.className).toContain('gap-2');
      expect(group.className).not.toMatch(/\bgap-1\b/);
    });

    it('トップバーの操作群が gap-2（8px）で並び、SP では折り返して画面外へ出ない', () => {
      const { container } = render(
        <BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />,
      );
      const topbar = container.querySelector('[data-slot="builder-topbar"]') as HTMLElement;
      const row = topbar.querySelector(':scope > div') as HTMLElement;
      // 新topbarは操作を同じ折返し行へ統合。8px間隔と縮小可能な行を保持する。
      expect(row.className).toContain('gap-2');
      expect(row.className).not.toMatch(/(?:^|\s)gap-1(?:\s|$)/);
      expect(row.className).toContain('flex-wrap');
      expect(row.className).toContain('min-w-0');
      expect(screen.getByRole('button', { name: '保存' }).closest('[data-slot="builder-topbar"]')).toBe(topbar);
    });

    it('シート一覧の行（選択ボタン + 削除ボタン）が gap-2（8px）で並ぶ', () => {
      render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
      fireEvent.click(screen.getByRole('button', { name: /^シートを切り替える:/ }));
      const deleteButton = screen.getByRole('button', { name: '「テストシート」を削除' });
      const row = deleteButton.closest('li') as HTMLElement;
      expect(row.className).toContain('gap-2');
      expect(row.className).not.toMatch(/\bgap-1\b/);
    });
  });
});

describe('BuilderClient 自動保存', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 既定の useFakeTimers() は queueMicrotask/performance まで偽装し React の
    // スケジューラが停止する（テストがタイムアウトする）ため、デバウンスに必要な
    // setTimeout/clearTimeout だけを偽装する。userEvent は fake timers 下で
    // ハングする（本ファイルで実測）ため、入力は fireEvent.change で行う。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const typeMarkdown = (value: string) =>
    fireEvent.change(screen.getByPlaceholderText('Markdown を入力...'), { target: { value } });

  it('編集停止から 0.6 秒後に自動保存が 1 回だけ走る（デバウンス）', async () => {
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    // 連続編集ではタイマーが引き直され、停止前は保存されない
    typeMarkdown('## A 追');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    typeMarkdown('## A 追記');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(mockSave).not.toHaveBeenCalled();
    // 最後の編集から 0.6 秒経過でちょうど 1 回保存される
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 't',
        sheetId: 'sheet-1',
        blocks: [
          { id: expect.any(String), order: expect.any(Number), type: 'markdown', data: { markdown: '## A 追記' } },
        ],
        expectedRevision: '5',
      }),
    );
    expect(screen.getByText('保存済み（自動）')).toBeInTheDocument();
    // dirty が解消済みなので、さらに時間が経過しても再保存されない
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
  });

  // R01: 応答の逆順到着。サーバ採番の版は単調増加なので、古い版の応答が後着しても
  // クライアントの版を戻してはいけない（戻すと次回保存が誤 Conflict する）。
  it('古い版の応答が後着しても版を戻さない（R01: 逆順到着対策）', async () => {
    mockSave.mockResolvedValueOnce({ updatedAt: new Date(), revision: '6' });
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    typeMarkdown('## A1');
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(mockSave).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: '5' }));

    // 直前より古い版 3 を返す応答（逆順到着の縮約モデル）
    mockSave.mockResolvedValueOnce({ updatedAt: new Date(), revision: '3' });
    typeMarkdown('## A12');
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(mockSave).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: '6' }));

    // 古い応答で版が 3 へ戻っていないことを、次の保存の期待版で確認する
    mockSave.mockResolvedValue({ updatedAt: new Date(), revision: '7' });
    typeMarkdown('## A123');
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(mockSave).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: '6' }));
  });

  // R01: 保存の飛行中に入った編集を、応答ハンドラが誤って「保存済み」へ戻さない。
  // 応答時の dirty 判定は自分のスナップショットではなくライブの items/title と比較する。
  it('保存中に入った編集は応答で dirty が解消されず、追撃保存が最新内容を送る', async () => {
    let resolveSave: (value: { updatedAt: Date; revision: string }) => void = () => {};
    mockSave.mockImplementationOnce(
      () =>
        new Promise<{ updatedAt: Date; revision: string }>((resolve) => {
          resolveSave = resolve;
        }),
    );
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    typeMarkdown('## A1');
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);

    // 飛行中の編集 — 古い応答がこの内容を消したり dirty を誤解消してはいけない
    typeMarkdown('## A12');
    await act(async () => {
      resolveSave({ updatedAt: new Date(), revision: '6' });
    });

    mockSave.mockResolvedValue({ updatedAt: new Date(), revision: '7' });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    // 追撃保存は「飛行中に編集した最新内容」と「応答で得た新版」を送る
    expect(mockSave).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedRevision: '6',
        blocks: [{ id: expect.any(String), order: expect.any(Number), type: 'markdown', data: { markdown: '## A12' } }],
      }),
    );
  });

  // 読み込みに失敗したまま保存すると、sheetId が空のまま既定シートを上書きしてしまう。
  it('読み込みに失敗しているときは自動保存も手動保存もしない', async () => {
    render(
      <BuilderClient
        initialBlocks={mdBlocks([''])}
        initialTitle=""
        sheets={[]}
        activeSheetId=""
        loadFailure="unknown"
        initialRevision="0"
      />,
    );
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    expect(screen.queryByLabelText('タイトル')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'テキスト' })).not.toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(mockSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('文書IDがないビルダーは自動保存から暗黙作成しない', async () => {
    render(
      <BuilderClient
        initialBlocks={mdBlocks(['## A'])}
        initialTitle="t"
        sheets={[]}
        activeSheetId=""
        initialRevision="0"
      />,
    );
    expect(screen.queryByPlaceholderText('Markdown を入力...')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新しいシートを作る' })).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(mockSave).not.toHaveBeenCalled();
  });

  // Codex 指摘の回帰テスト（手動保存側と同じ理由）。自動保存でタイトルが変わった場合も
  // サイドバーの sheet.list を invalidate してタイトルの追従を保証する。
  it('タイトル変更を含む自動保存は sheet.list を invalidate する', async () => {
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="旧" {...defaultProps} />);
    fireEvent.change(screen.getByLabelText('タイトル'), { target: { value: '新タイトル（自動保存）' } });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockInvalidate).toHaveBeenCalledTimes(1);
  });

  it('内容のみの自動保存（タイトル不変）は sheet.list を invalidate しない', async () => {
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="変わらないタイトル" {...defaultProps} />);
    typeMarkdown('## A 追記');
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockInvalidate).not.toHaveBeenCalled();
  });

  it('シート切替でunmountした後の保存応答から追撃保存を送らない', async () => {
    let resolveFirst!: (value: { revision: string }) => void;
    mockSave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const view = render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    typeMarkdown('## Aa');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    typeMarkdown('## Aab');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    view.unmount();
    await act(async () => {
      resolveFirst({ revision: '6' });
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
  });

  it('保存の実行中に編集が入ると、完了後にちょうど 1 回だけ追撃保存する', async () => {
    let resolveFirst!: (value: { updatedAt: Date }) => void;
    mockSave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    typeMarkdown('## Aa');
    // 1 回目の自動保存が開始される（未完了のまま保持）
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(screen.getByText('保存中…')).toBeInTheDocument();
    // 保存中に編集 → デバウンス満了しても実行中なので追撃の予約のみ
    typeMarkdown('## Aab');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    // 1 回目が完了すると追撃保存がちょうど 1 回走り、保存中の編集分が含まれる
    await act(async () => {
      resolveFirst({ updatedAt: new Date() });
    });
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(mockSave).toHaveBeenLastCalledWith(
      expect.objectContaining({
        blocks: [{ id: expect.any(String), order: expect.any(Number), type: 'markdown', data: { markdown: '## Aab' } }],
      }),
    );
    // 追撃は 1 回きり（それ以上の再保存は走らない）
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(mockSave).toHaveBeenCalledTimes(2);
  });

  it('競合の初回で自動保存を恒久停止し、ダイアログではなく競合バナーを表示する', async () => {
    mockSave.mockRejectedValueOnce(trpcClientError('CONFLICT'));
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    typeMarkdown('## Aa');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    // 自動保存の競合はダイアログを出さない（インジケータ＋再読み込みボタンで通知）
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByText('競合 — 再読み込みが必要')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '再読み込み' })).toBeInTheDocument();
    // 以降どれだけ編集してデバウンスが満了しても自動保存は走らない（競合スパム防止）
    typeMarkdown('## Aabc');
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    // バナーは 1 個だけ表示される
    expect(screen.getAllByText('競合 — 再読み込みが必要')).toHaveLength(1);
  });

  it('自動保存の失敗（非競合）は同一内容で無限リトライせず、新しい編集で再試行する', async () => {
    mockSave.mockRejectedValueOnce(new Error('network unavailable'));
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    typeMarkdown('## Aa');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    // 失敗はインジケータでユーザーへ通知する
    expect(screen.getByText('自動保存に失敗 — 保存ボタンで再試行')).toBeInTheDocument();
    // 同一内容のままでは status 遷移だけでタイマーが再armされず、時間経過だけでは再試行しない
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    // 新しい編集が入ると再デバウンスして再試行する（2 回目は成功して保存済みになる）
    typeMarkdown('## Aab');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(screen.getByText('保存済み（自動）')).toBeInTheDocument();
  });

  it('認証失効後の追加入力を保持し、自動再試行を止めて明示保存成功後に復帰する', async () => {
    mockSave.mockRejectedValueOnce(trpcClientError('UNAUTHORIZED'));
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    typeMarkdown('## Aa');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByText('認証の有効期限が切れました')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '別のタブで認証する' })).toHaveAttribute('target', '_blank');
    typeMarkdown('## Aab');
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '認証後に保存を再試行' }));
    });
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(mockSave.mock.calls[1][0].blocks[0].data.markdown).toBe('## Aab');
    expect(screen.queryByText('認証の有効期限が切れました')).not.toBeInTheDocument();
    typeMarkdown('## Aabc');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mockSave).toHaveBeenCalledTimes(3);
  });

  it('markdown へ落ちないフィールド（プロフィールの所属会社）の編集でも dirty になり自動保存される', async () => {
    const profileBlock: Block[] = [
      {
        id: 'profile-1',
        type: 'profile',
        order: 0,
        data: { name: 'テスト太郎', title: 'エンジニア', pr: '', strengths: [], meta: {} },
      },
    ];
    render(<BuilderClient initialBlocks={profileBlock} initialTitle="t" {...defaultProps} />);
    fireEvent.change(screen.getByLabelText('所属会社'), { target: { value: '株式会社 RITMO' } });
    // markdown 比較の旧スナップショットでは検知できなかった編集が dirty になる
    expect(screen.getByText('未保存の変更')).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        blocks: [
          {
            id: expect.any(String),
            order: expect.any(Number),
            type: 'profile',
            data: expect.objectContaining({ company: '株式会社 RITMO' }),
          },
        ],
      }),
    );
  });

  it('アウトラインを折り畳み展開しただけでは空 project ブロックが追加されず、dirty にも自動保存にもならない', async () => {
    // ensureProjectBlock 廃止の回帰テスト（issue #128）。ProjectEditor は data 未指定時に
    // {companies:[],items:[]} へフォールバックするため、タブを開くだけではブロックを
    // 追加する必要がない。追加していれば（サーバがもう空ブロックを drop しないため）
    // dirty になり、放置後に自動保存されてしまう。
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    fireEvent.click(screen.getByTitle('集中モード（ナビを畳む）'));
    fireEvent.click(screen.getByRole('button', { name: 'アウトラインを展開' }));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(mockSave).not.toHaveBeenCalled();
    expect(screen.queryByText('未保存の変更')).not.toBeInTheDocument();
  });

  it('全ブロックが空のときは自動保存をスキップする（全消し保存ガード）', async () => {
    render(<BuilderClient initialBlocks={mdBlocks(['## A'])} initialTitle="t" {...defaultProps} />);
    // 全内容を消す → dirty だが全ブロック空なので自動保存しない
    typeMarkdown('');
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(mockSave).not.toHaveBeenCalled();
    expect(screen.getByText('未保存の変更')).toBeInTheDocument();
  });
});
