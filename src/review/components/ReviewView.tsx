import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, FileText, Plus, Save, Sparkles, Trash2, X } from 'lucide-react';
import {
  addReviewItem,
  activeReviewItems,
  activeReviewAnnotations,
  activeTextVersion,
  applyAiAnalysis,
  applyVoiceTranscript,
  appendTextSegment,
  appendVoiceSegment,
  completeDailyReview,
  createDailyReview,
  removeReviewItem,
  restoreCompletedVersion,
  setVoiceInterimTranscript,
  setVoiceTranscriptionState,
  updateVoiceAudio,
  updateReviewItem,
  updateTextSegment,
  updateVoiceTranscript,
  withdrawLastInputSegment,
  type DailyReview,
  type ReviewSection,
  type VoiceInputSegment,
  type VoiceAudioRetention,
} from '@/review/model';
import { cleanExpiredVoiceAudio, eraseVoiceAudio, localReviewDeviceId, prepareVoiceWav, recoverStoredVoiceAudio, settleVoiceAudioRetention, type CapturedVoiceAudio } from '@/review/audio';
import AnnotatedReviewText from '@/review/components/AnnotatedReviewText';
import ReviewArchive from '@/review/components/ReviewArchive';
import VoiceCaptureButton from '@/review/components/VoiceCaptureButton';
import { REVIEW_SYNC_CHANGED, loadDailyReviews, loadReviewSyncStates, loadReviewTextDrafts, saveDailyReview, updateDailyReviews, saveReviewTextDrafts, type ReviewSyncState } from '@/review/repository';
import { enqueueReviewSync, fetchRemoteReview, flushReviewOutbox, recordReviewRemoteConflict, recordReviewServerRevision, resolveReviewConflict, sterilizeAsrDraft, structureReview, transcribeVoiceSegment, type PersonalTerm } from '@/review/sync';
import { useAuth } from '@/auth/AuthContext';
import { todayStr } from '@/utils/dateSafe';

const sections: { id: ReviewSection; title: string; hint: string }[] = [
  { id: 'progress', title: '今日进展', hint: '完成、部分完成或正在推进的事情' },
  { id: 'problems', title: '问题与原因', hint: '困难、偏差和已明确的原因' },
  { id: 'adjustments', title: '接下来怎么调整', hint: '你明确想做的调整或下一步' },
  { id: 'summary', title: '今日总结', hint: '只概括已有内容，不增加新的事实' },
];

interface ReviewViewProps {
  targetDate: string;
  onClose: () => void;
  initialMode?: 'today' | 'archive';
}

export default function ReviewView({ targetDate, onClose, initialMode = 'today' }: ReviewViewProps) {
  const auth = useAuth();
  const [reviews, setReviews] = useState<DailyReview[] | null>(null);
  const [textDrafts, setTextDrafts] = useState<Record<string, string> | null>(null);
  const [syncStates, setSyncStates] = useState<Record<string, ReviewSyncState> | null>(null);
  const [reviewDate, setReviewDate] = useState(targetDate);
  const [itemText, setItemText] = useState('');
  const [itemSection, setItemSection] = useState<ReviewSection>('progress');
  const [storageError, setStorageError] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [isStructuring, setIsStructuring] = useState(false);
  const [transcribingSegmentId, setTranscribingSegmentId] = useState<string | null>(null);
  const [audioRetention, setAudioRetention] = useState<VoiceAudioRetention>(() => (localStorage.getItem('smart-line-review-audio-retention') as VoiceAudioRetention) || 'delete_after_transcription');
  const [voiceConsent, setVoiceConsent] = useState(() => localStorage.getItem('smart-line-review-voice-consent-v1') === 'accepted');
  const [personalTerms, setPersonalTerms] = useState<PersonalTerm[]>(() => { try { const value = JSON.parse(localStorage.getItem('smart-line-review-personal-terms-v1') ?? '[]'); return Array.isArray(value) ? value.filter((item): item is PersonalTerm => item && typeof item.from === 'string' && typeof item.to === 'string').slice(0, 30) : []; } catch { return []; } });
  const [viewMode, setViewMode] = useState<'source' | 'organized'>('source');
  const [pageMode, setPageMode] = useState<'today' | 'archive'>(initialMode);
  const viewRef = useRef<HTMLElement | null>(null);
  const reviewsRef = useRef<DailyReview[] | null>(null);
  const owner = auth.enabled && auth.status === 'authenticated' ? auth.userId : undefined;
  const syncEnabled = Boolean(owner);
  const reviewsReady = reviews !== null;
  const publishReview = useCallback((next: DailyReview) => {
    const nextReviews = [...(reviewsRef.current ?? []).filter((item) => item.id !== next.id), next]
      .sort((left, right) => right.reviewDate.localeCompare(left.reviewDate));
    reviewsRef.current = nextReviews;
    setReviews(nextReviews);
  }, []);

  useEffect(() => setReviewDate(targetDate), [targetDate]);
  useEffect(() => setViewMode('source'), [reviewDate]);

  useEffect(() => {
    let active = true;
    void Promise.all([loadDailyReviews(), loadReviewTextDrafts(), loadReviewSyncStates(), cleanExpiredVoiceAudio()]).then(async ([storedReviews, drafts, states]) => {
      const repaired = await Promise.all(storedReviews.map(async (stored) => {
        let changed = false;
        const inputSegments = await Promise.all(stored.inputSegments.map(async (segment) => {
          if (segment.type !== 'voice' || segment.transcriptionState !== 'recording') return segment;
          const audio = segment.originDeviceId === localReviewDeviceId() ? await recoverStoredVoiceAudio(segment.id) : null;
          changed = true;
          return audio ? { ...segment, audio: { mimeType: audio.mimeType, durationMs: audio.durationMs, chunkCount: audio.chunkCount, byteLength: audio.byteLength, sampleRate: audio.sampleRate }, transcriptionState: 'interrupted' as const } : { ...segment, transcriptionState: 'audio_unavailable' as const };
        }));
        return changed ? { ...stored, inputSegments, updatedAt: new Date().toISOString() } : stored;
      }));
      if (!active) return;
      reviewsRef.current = repaired; setReviews(repaired); setTextDrafts(drafts); setSyncStates(states);
      const repairs = new Map(repaired.flatMap((item, index) => item === storedReviews[index]
        ? [] : [[item.id, { before: storedReviews[index], after: item }] as const]));
      if (repairs.size) await updateDailyReviews((current) => current.map((item) => {
        const repair = repairs.get(item.id);
        return repair && item.updatedAt === repair.before.updatedAt && item.revision === repair.before.revision ? repair.after : item;
      }));
    }).catch(() => { if (active) setStorageError('无法恢复本地录音，请暂时不要清理浏览器数据。'); });
    return () => { active = false; };
  }, []);

  const flushSync = useCallback(() => {
    if (!syncEnabled) return;
    void flushReviewOutbox(owner).then(setSyncStates).catch(() => setStorageError('同步队列读取失败，本机内容仍已保存。'));
  }, [owner, syncEnabled]);

  useEffect(() => {
    if (!syncEnabled) return;
    let active = true;
    let sequence = 0;
    const refresh = () => {
      const current = ++sequence;
      void loadReviewSyncStates().then((states) => {
        if (active && current === sequence) setSyncStates(states);
      }).catch(() => {
        if (active && current === sequence) setStorageError('同步队列读取失败，本机内容仍已保存。');
      });
    };
    window.addEventListener(REVIEW_SYNC_CHANGED, refresh);
    return () => { active = false; window.removeEventListener(REVIEW_SYNC_CHANGED, refresh); };
  }, [syncEnabled]);

  useEffect(() => {
    if (!syncEnabled || !reviewsReady) return;
    let active = true;
    void fetchRemoteReview(reviewDate, owner).then((remote) => {
      if (!active || !remote || reviewsRef.current?.some((item) => item.reviewDate === reviewDate)) return;
      publishReview(remote.review);
      void saveDailyReview(remote.review).catch(() => setStorageError('云端复盘未能缓存到本机。'));
      void recordReviewServerRevision(remote.review.id, remote.serverRevision, owner).then(setSyncStates)
        .catch(() => setStorageError('云端复盘版本未能保存，请稍后重试同步。'));
    }).catch(() => undefined);
    return () => { active = false; };
  }, [owner, reviewDate, syncEnabled, reviewsReady, publishReview]);

  const review = useMemo(() => reviews?.find((item) => item.reviewDate === reviewDate) ?? null, [reviewDate, reviews]);
  const update = useCallback((next: DailyReview, shouldSync = true) => {
    publishReview(next);
    const persist = async (): Promise<Record<string, ReviewSyncState> | null> => {
      // Save before waiting on the network queue; later edits must not be
      // overwritten by an earlier full-list snapshot or server acknowledgement.
      try { await saveDailyReview(next); }
      catch (error) { console.error('[review] 本机保存失败', error); setStorageError('本机保存失败，请暂时不要关闭页面。'); return null; }
      let queued: Record<string, ReviewSyncState> | null = null;
      if (shouldSync && syncEnabled) {
        try { queued = await enqueueReviewSync(next, owner); setSyncStates(queued); }
        catch { setStorageError('同步队列保存失败，本机内容仍会保存。'); }
      }
      if (!queued || queued[next.id]?.status === 'conflict') return queued;
      try { const states = await flushReviewOutbox(owner); setSyncStates(states); return states; }
      catch { setStorageError('同步失败，本机内容和待传队列仍已保存。'); return queued; }
    };
    return persist();
  }, [owner, syncEnabled, publishReview]);
  const current = review ?? createDailyReview(reviewDate);
  const currentItems = activeReviewItems(current);
  const sourceText = textDrafts?.[reviewDate] ?? '';
  const changePage = (mode: 'today' | 'archive') => { setPageMode(mode); viewRef.current?.scrollTo(0, 0); };
  const updateSourceText = (text: string) => {
    setTextDrafts((currentDrafts) => {
      const nextDrafts = { ...(currentDrafts ?? {}), [reviewDate]: text };
      void saveReviewTextDrafts(nextDrafts).catch((error) => { console.error('[review] 输入草稿保存失败', error); setStorageError('输入草稿未能保存，请暂时不要关闭页面。'); });
      return nextDrafts;
    });
  };

  const saveSource = () => {
    const next = appendTextSegment(current, sourceText);
    if (next === current) return;
    update(next);
    updateSourceText('');
  };
  const transcribeVoice = async (reviewToTranscribe: DailyReview, segmentId: string, force = false) => {
    if (!syncEnabled) { setStorageError('登录后才能识别语音；录音仍只保存在本机。'); return; }
    const voice = reviewToTranscribe.inputSegments.find((segment): segment is VoiceInputSegment => segment.id === segmentId && segment.type === 'voice');
    if (!voice) return;
    if (voice.originDeviceId !== localReviewDeviceId()) { setStorageError('请回到录制这段语音的设备继续识别；音频不会上传到其他设备。'); return; }
    setStorageError(null); setTranscribingSegmentId(segmentId);
    const processing = setVoiceTranscriptionState(reviewToTranscribe, segmentId, 'transcribing');
    await update(processing, false);
    try {
      try {
        setSyncStates(await enqueueReviewSync(processing, owner));
        const states = await flushReviewOutbox(owner);
        setSyncStates(states);
        if (states[processing.id]?.status !== 'synced') throw new Error('请先联网同步这段语音的记录，再重试识别。');
        const wav = await prepareVoiceWav({ segmentId, ...voice.audio });
        const receipt = await transcribeVoiceSegment(processing.reviewDate, segmentId, wav, force, personalTerms);
        setSyncStates(await recordReviewServerRevision(receipt.review.id, receipt.serverRevision, owner));
        const latest = reviewsRef.current?.find((item) => item.id === processing.id);
        const receivedVoice = receipt.review.inputSegments.find((segment): segment is VoiceInputSegment => segment.id === segmentId && segment.type === 'voice');
        if (latest) {
          const next = latest === processing ? receipt.review
            : applyVoiceTranscript(latest, segmentId, receipt.transcript, receivedVoice?.providerReceipt);
          // Persist the latest local document before audio retention can delete it.
          publishReview(next);
          await saveDailyReview(next);
          if (latest !== processing) {
            setSyncStates(await enqueueReviewSync(next, owner));
            flushSync();
          }
        }
      } catch (error) {
        const latest = reviewsRef.current?.find((item) => item.id === processing.id);
        if (latest) update(setVoiceTranscriptionState(latest, segmentId, 'retryable_failed'));
        setStorageError(error instanceof Error ? error.message : '语音识别失败，请稍后重试。');
        return;
      }
      try {
        await settleVoiceAudioRetention({ segmentId, ...voice.audio }, voice.audioRetention);
      } catch {
        setStorageError('转写已保存，但本机音频清理失败；转写结果不会受影响，可稍后手动撤回该片段清理音频。');
      }
    } finally { setTranscribingSegmentId(null); }
  };
  const beginVoice = (segmentId: string) => {
    const base = reviewsRef.current?.find((item) => item.reviewDate === reviewDate) ?? createDailyReview(reviewDate);
    const next = appendVoiceSegment(base, {
      id: segmentId,
      type: 'voice',
      originDeviceId: localReviewDeviceId(),
      audioStorageScope: 'local_only',
      audioRetention,
      transcriptionState: 'recording',
      audio: { mimeType: 'audio/wav', durationMs: 0, chunkCount: 0, byteLength: 0, sampleRate: 16_000 },
    });
    update(next, false);
  };
  const pauseVoice = async (audio: CapturedVoiceAudio) => {
    const base = reviewsRef.current?.find((item) => item.inputSegments.some((segment) => segment.id === audio.segmentId));
    if (!base) throw new Error('录音片段未建立，请重新开始。');
    const next = updateVoiceAudio(base, audio.segmentId, { mimeType: audio.mimeType, durationMs: audio.durationMs, chunkCount: audio.chunkCount, byteLength: audio.byteLength, sampleRate: audio.sampleRate }, 'waiting_transcription');
    const states = await update(next, true);
    if (syncEnabled) {
      if (states?.[next.id]?.status !== 'synced') return;
      const wav = await prepareVoiceWav(audio).catch(() => null);
      if (!wav) return;
      try {
        const receipt = await transcribeVoiceSegment(next.reviewDate, audio.segmentId, wav, false, personalTerms, true);
        const latest = reviewsRef.current?.find((item) => item.id === next.id);
        if (latest) update(setVoiceInterimTranscript(latest, audio.segmentId, receipt.transcript), false);
      } catch { /* interim draft is best-effort; the audio stays local for the final request */ }
    }
  };
  const finishVoice = async (audios: CapturedVoiceAudio[]) => {
    for (const audio of audios) {
      const base = reviewsRef.current?.find((item) => item.inputSegments.some((segment) => segment.id === audio.segmentId));
      if (base) await transcribeVoice(base, audio.segmentId);
    }
  };
  const transcribeRef = useRef(transcribeVoice);
  transcribeRef.current = transcribeVoice;
  const autoRetrying = useRef(false);
  // 离线兜底：恢复联网后自动补识别本机待转写录音（音频仍只存本机，识别仍走一次性上传）。
  useEffect(() => {
    if (!syncEnabled || !voiceConsent || !reviewsReady) return;
    const retryPending = () => {
      if (autoRetrying.current || !navigator.onLine) return;
      const latest = reviewsRef.current?.find((item) => item.reviewDate === reviewDate);
      const pending = latest?.inputSegments.filter((segment) => segment.type === 'voice'
        && segment.originDeviceId === localReviewDeviceId()
        && (segment.transcriptionState === 'waiting_transcription' || segment.transcriptionState === 'retryable_failed')
        && segment.audio.byteLength > 0) ?? [];
      if (!pending.length) return;
      autoRetrying.current = true;
      void (async () => {
        for (const segment of pending) {
          const base = reviewsRef.current?.find((item) => item.reviewDate === reviewDate);
          if (!base) break;
          try { await transcribeRef.current(base, segment.id); }
          catch { break; }
        }
        autoRetrying.current = false;
      })();
    };
    retryPending();
    window.addEventListener('online', retryPending);
    return () => window.removeEventListener('online', retryPending);
  }, [reviewDate, syncEnabled, voiceConsent, reviewsReady]);
  const saveItem = () => {
    const next = addReviewItem(current, itemSection, itemText);
    if (next === current) return;
    update(next);
    setItemText('');
  };
  const finish = () => update(completeDailyReview(current));
  const updateSource = (segmentId: string, text: string) => {
    const next = updateTextSegment(current, segmentId, text);
    if (next !== current) update(next);
  };
  const updateItem = (itemId: string, text: string) => {
    const next = updateReviewItem(current, itemId, text);
    if (next !== current) update(next);
  };
  const removeItem = (itemId: string) => update(removeReviewItem(current, itemId));
  const learnPersonalTerm = (segment: VoiceInputSegment) => {
    const from = segment.asrText?.trim(); const to = segment.correctedText?.trim();
    if (!from || !to || from === to || from.length > 80 || to.length > 80) { setStorageError('请先把本段转写改成不超过 80 字的常用表达。'); return; }
    const next = [{ from, to }, ...personalTerms.filter((item) => item.from !== from)].slice(0, 30);
    setPersonalTerms(next); localStorage.setItem('smart-line-review-personal-terms-v1', JSON.stringify(next));
  };
  const withdrawLast = () => { const last = current.inputSegments.at(-1); const next = withdrawLastInputSegment(current); if (next !== current) { update(next); if (last?.type === 'voice' && last.originDeviceId === localReviewDeviceId()) void eraseVoiceAudio({ segmentId: last.id, ...last.audio }).catch(() => setStorageError('原始记录已撤回，但本机音频未能清理。')); } };
  const restoreVersion = (versionId: string) => update(restoreCompletedVersion(current, versionId));
  const runAi = async () => {
    if (!syncEnabled) { setAiError('登录并启用云端配置后，才能使用 AI 整理。'); return; }
    if (!current.inputSegments.some((segment) => segment.type === 'text' || segment.asrText || segment.correctedText)) { setAiError('先保存文字记录，或先完成一段语音识别。'); return; }
    setAiError(null); setIsStructuring(true);
    try {
      const analysis = await structureReview(current);
      const latest = reviewsRef.current?.find((item) => item.id === current.id);
      if (latest !== current) { setAiError('整理期间内容已更新，已保留最新记录；请重新运行 AI 整理。'); return; }
      update(applyAiAnalysis(latest, analysis.candidates, analysis.annotations));
    }
    catch (error) { setAiError(error instanceof Error ? error.message : 'AI 整理暂时不可用。'); }
    finally { setIsStructuring(false); }
  };
  const resolveConflict = () => {
    void resolveReviewConflict(current, owner).then(({ states, review: merged }) => { update(merged, false); setSyncStates(states); return flushReviewOutbox(owner); }).then(setSyncStates).catch(() => setStorageError('冲突处理未能加入同步队列。'));
  };

  if (!reviews || !textDrafts || !syncStates) return <div className="review-view review-view--loading" role="status">正在打开复盘…</div>;
  const accountStates = Object.fromEntries(Object.entries(syncStates).filter(([, state]) => !state.ownerId || state.ownerId === owner));
  const syncState = accountStates[current.id] ?? { serverRevision: null, status: 'local_only' as const };

  return (
    <main ref={viewRef} className={`review-view ${pageMode === 'archive' ? 'review-view--archive' : ''}`} aria-label="每日复盘">
      <header className="review-view__header">
        <div><p>每日复盘 · {pageMode === 'archive' ? '所有记录' : reviewDate}</p><h1>{pageMode === 'archive' ? '过去的复盘' : reviewDate === todayStr() ? '今天发生了什么？' : '这一天发生了什么？'}</h1></div>
        <div className="review-view__header-actions">
          {pageMode === 'today' && <span className={`review-sync-dot review-sync-dot--${syncState.status}`} title={syncState.status === 'synced' ? '已同步到云端' : syncState.status === 'sync_pending' ? '已保存到本机，等待同步' : syncState.status === 'sync_error' ? '同步失败，等待重试' : syncState.status === 'conflict' ? '发现冲突待处理' : '仅保存在本机'} aria-label="同步状态" role="img" />}
          {pageMode === 'today' && syncEnabled && review && <button type="button" className="review-button review-button--ghost" onClick={() => void update(current)}>立即同步</button>}
          <button type="button" className="review-button" onClick={onClose}><X size={16} />返回每日安排</button>
        </div>
      </header>
      <nav className="review-page-tabs" aria-label="每日复盘页面">
        <button type="button" className={pageMode === 'today' ? 'is-active' : ''} onClick={() => changePage('today')} aria-current={pageMode === 'today' ? 'page' : undefined}>当天复盘</button>
        <button type="button" className={pageMode === 'archive' ? 'is-active' : ''} onClick={() => changePage('archive')} aria-current={pageMode === 'archive' ? 'page' : undefined}>所有记录</button>
      </nav>
      {storageError && <p className="review-storage-error" role="alert">{storageError}</p>}
      {aiError && <p className="review-storage-error" role="alert">{aiError}</p>}
      {pageMode === 'archive' ? <ReviewArchive key={auth.userId ?? 'local'} reviews={reviews} textDrafts={textDrafts} syncStates={accountStates} syncEnabled={syncEnabled} onOpenDate={(date, remote) => {
        const local = reviewsRef.current?.find((item) => item.reviewDate === date);
        if (!local && remote) {
          publishReview(remote.review);
          void saveDailyReview(remote.review).catch(() => setStorageError('云端复盘未能缓存到本机。'));
          void recordReviewServerRevision(remote.review.id, remote.serverRevision, owner).then(setSyncStates).catch(() => setStorageError('云端版本未能保存，请稍后重试同步。'));
        } else if (local && remote && remote.serverRevision > (accountStates[local.id]?.serverRevision ?? 0)) {
          void recordReviewRemoteConflict(local.id, remote, owner).then(setSyncStates)
            .catch(() => setStorageError('同步冲突状态未能保存，请暂时不要关闭页面。'));
        }
        setReviewDate(date);
        changePage('today');
      }} /> : <>

      <section className="review-card review-card--source">
        <textarea value={sourceText} onChange={(event) => updateSourceText(event.target.value)} placeholder="随便写写今天做了什么、哪里没做好、接下来怎么调整；也可以点右边直接说。" aria-label="记录今天发生的事" />
        <div className="review-source-actions"><button type="button" className="review-button review-button--primary" onClick={saveSource} disabled={!sourceText.trim()}><Save size={16} />保存为记录</button><VoiceCaptureButton disabled={!voiceConsent} retention={audioRetention} onStarted={beginVoice} onPaused={pauseVoice} onFinished={finishVoice} onError={setStorageError} /></div>
        <details className="review-voice-settings"><summary>语音与隐私说明</summary><div><label><input type="checkbox" checked={voiceConsent} onChange={(event) => { setVoiceConsent(event.target.checked); localStorage.setItem('smart-line-review-voice-consent-v1', event.target.checked ? 'accepted' : ''); }} />我知晓：点击“暂停思考”或“说完了”会把该段录音一次性发送给语音服务转写；失败的待识别片段会在重新联网后自动重试，原始音频不会同步到工作区云端。</label><label>本机音频<select value={audioRetention} onChange={(event) => { const value = event.target.value as VoiceAudioRetention; setAudioRetention(value); localStorage.setItem('smart-line-review-audio-retention', value); }}><option value="delete_after_transcription">转写确认后删除</option><option value="keep_7_days">保留 7 天</option><option value="keep_30_days">保留 30 天</option></select></label></div></details>
      </section>

      <nav className="review-view-tabs" aria-label="复盘查看模式">
        <button type="button" className={viewMode === 'source' ? 'is-active' : ''} onClick={() => setViewMode('source')}><i aria-hidden="true">1</i>原文标注</button>
        <button type="button" className={viewMode === 'organized' ? 'is-active' : ''} onClick={() => setViewMode('organized')}><i aria-hidden="true">2</i>AI 整理</button>
      </nav>

      <div className="review-shared-actions review-shared-actions--compact">
        {syncEnabled && <span>已保存到本机，等待同步</span>}
      </div>
      {syncState.status === 'conflict' && <div className="review-conflict review-conflict--shared" role="alert"><span>{syncState.error}</span><button type="button" className="review-button" onClick={resolveConflict}>合并两台设备记录</button>{syncState.remoteReview && <details><summary>查看云端版本</summary><ul>{activeReviewItems(syncState.remoteReview).map((item) => <li key={item.itemId}>{sections.find((section) => section.id === item.section)?.title}：{item.text}</li>)}</ul></details>}</div>}

      {viewMode === 'source' && <>
        <AnnotatedReviewText key={current.id} review={current} onChange={update} onAnalyze={() => void runAi()} analyzing={isStructuring} />
        {currentItems.some((item) => item.section === 'summary') && <section className="review-card review-ai-summary"><div><span className="review-card__eyebrow">AI 生成内容</span><h2>今日总结</h2><p>以下内容是 AI 对原文的概括，不是你的原话。</p></div><ul>{currentItems.filter((item) => item.section === 'summary').map((item) => <li key={item.itemId}>{item.text}</li>)}</ul></section>}
      </>}

      {viewMode === 'organized' && <section className="review-card">
        <div className="review-card__title"><div><span className="review-card__eyebrow">整理结果</span><h2>复盘内容</h2></div><span className={`review-status review-status--${current.reviewStatus}`}>{current.reviewStatus === 'completed' ? '已完成' : '草稿'}</span></div>
        <div className="review-actions"><button type="button" className="review-button" onClick={runAi} disabled={isStructuring || !current.inputSegments.some((segment) => segment.type === 'text' || segment.asrText || segment.correctedText)}><Sparkles size={16} />{isStructuring ? '正在整理…' : 'AI 整理'}</button></div>
        <div className="review-add-item">
          <select value={itemSection} onChange={(event) => setItemSection(event.target.value as ReviewSection)} aria-label="复盘区域">
            {sections.map((section) => <option key={section.id} value={section.id}>{section.title}</option>)}
          </select>
          <input value={itemText} onChange={(event) => setItemText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') saveItem(); }} placeholder="添加一条明确的记录" />
          <button type="button" className="review-button" onClick={saveItem} disabled={!itemText.trim()}><Plus size={16} />添加</button>
        </div>
        <div className="review-sections">
          {sections.map((section) => {
            const items = currentItems.filter((item) => item.section === section.id);
            return <section key={section.id} className="review-section"><h3>{section.title}</h3><p>{section.hint}</p>{items.length ? <ul>{items.map((item) => <li key={item.itemId} className={item.locked ? 'is-locked' : ''}><textarea defaultValue={item.text} onBlur={(event) => updateItem(item.itemId, event.target.value)} aria-label={`编辑${section.title}`} /><button type="button" onClick={() => removeItem(item.itemId)} aria-label={`删除${item.text}`}><Trash2 size={13} /></button></li>)}</ul> : <span className="review-empty">还没有内容</span>}</section>;
          })}
        </div>
      </section>}

      <div className="review-shared-footer"><span>{current.inputSegments.length} 段原始记录 · {syncState.status === 'synced' ? '已同步到云端' : syncEnabled ? '已保存到本机，等待同步' : '已保存到本机'}</span><span className="review-source-actions"><button type="button" className="review-button review-button--ghost" onClick={withdrawLast} disabled={!current.inputSegments.length}>撤回上一段</button><button type="button" className="review-button review-button--primary" onClick={finish} disabled={current.reviewStatus === 'completed'}><Check size={16} />{current.reviewStatus === 'completed' ? '已完成' : '完成复盘'}</button></span></div>

      <details className="review-history-drawer"><summary>完成快照<span>{current.completedVersions.length} 个版本 · 恢复会创建新草稿</span></summary><div>
      {current.completedVersions.length > 0 && <section className="review-card review-card--completed-versions"><div><span className="review-card__eyebrow">完成版本</span><h2>完成时的快照</h2><p>恢复会创建新的工作草稿，不会修改历史快照。</p></div>{current.completedVersions.map((version) => <article key={version.id}><div className="review-version-heading"><h3>第 {version.versionNo} 版 · {new Date(version.completedAt ?? version.createdAt).toLocaleString()}</h3><button type="button" className="review-button" onClick={() => restoreVersion(version.id)}>恢复为草稿</button></div>{version.items.length ? <ul>{version.items.map((item) => <li key={item.itemId}><strong>{sections.find((section) => section.id === item.section)?.title}：</strong>{item.text}</li>)}</ul> : <span className="review-empty">完成时没有整理条目</span>}</article>)}</section>}
      </div></details>
      {viewMode === 'source' && current.inputSegments.length > 0 && <section className="review-card review-card--history"><div className="review-card__title"><div><span className="review-card__eyebrow">转写与原始记录</span><h2>校正权威原文</h2><p>编辑后会生成新的文本版本；不能安全迁移的人工标注会保留并提示确认。</p></div><FileText size={19} /></div><ol>{current.inputSegments.map((segment) => segment.type === 'text'
        ? <li key={segment.id}><textarea defaultValue={segment.text} onBlur={(event) => updateSource(segment.id, event.target.value)} aria-label="编辑原始记录" /></li>
        : <li key={segment.id} className="review-voice-segment"><strong>语音片段 · {Math.ceil(segment.audio.durationMs / 1_000)} 秒</strong>{segment.asrText || segment.correctedText ? <><textarea defaultValue={segment.correctedText ?? segment.asrText} onBlur={(event) => { const next = updateVoiceTranscript(current, segment.id, event.target.value); if (next !== current) update(next); }} aria-label="校对语音转写" />{(() => { const raw = segment.correctedText ?? segment.asrText ?? ''; const qa = sterilizeAsrDraft(raw, personalTerms); return qa.draft !== raw ? <span className="review-voice-qa">质检预览（不改原文）：{qa.draft}{qa.highlights.length ? ` · 命中常用词 ${qa.highlights.length} 处` : ''}</span> : null; })()}<span className="review-source-actions"><button type="button" className="review-button" onClick={() => learnPersonalTerm(segment)}>校对后加入常用词</button><button type="button" className="review-button" disabled={!syncEnabled || transcribingSegmentId === segment.id} onClick={() => void transcribeVoice(current, segment.id, true)}>重新识别（需保留本机音频）</button></span></> : segment.originDeviceId !== localReviewDeviceId() ? <span>该语音仍在录制设备；请回到原设备继续识别。</span> : segment.interimTranscript ? <><p className="review-voice-draft" aria-live="polite"><span className="review-voice-draft__badge">草稿 · 未确认</span>{segment.interimTranscript}</p><span>暂停时自动生成，仅供预览；说完了会替换为终稿，失败也不会丢录音。</span></> : <><span>{segment.transcriptionState === 'recording' ? '录音意外中断时会在下次打开时恢复已保存部分。' : segment.transcriptionState === 'interrupted' ? '录音已中断；已保存部分仍在本机。可继续说（将建立新片段）或点击完成并识别。' : segment.transcriptionState === 'audio_unavailable' ? '本机音频未完整保存或已被清理，无法识别。' : segment.transcriptionState === 'transcribing' ? '正在识别语音…' : segment.transcriptionState === 'retryable_failed' ? '识别失败，录音仍在本机。' : '仅保存在本机；联网后会自动补识别，也可手动点击“说完了”。'}</span>{segment.transcriptionState !== 'audio_unavailable' && <button type="button" className="review-button" disabled={!syncEnabled || transcribingSegmentId === segment.id || segment.transcriptionState === 'transcribing'} onClick={() => void transcribeVoice(current, segment.id)}>{transcribingSegmentId === segment.id ? '正在识别…' : segment.transcriptionState === 'retryable_failed' ? '重试识别' : '完成并识别'}</button>}</>}</li>)}</ol></section>}
      {current.conflictSnapshots.length > 0 && <section className="review-card"><div><span className="review-card__eyebrow">冲突快照</span><h2>人工编辑的可追溯副本</h2></div>{current.conflictSnapshots.map((snapshot) => <details key={snapshot.id}><summary>{new Date(snapshot.createdAt).toLocaleString()}：{snapshot.message}</summary><p>本机：{snapshot.localItems.map((item) => item.text).join('；') || '无'}</p><p>云端：{snapshot.remoteItems.map((item) => item.text).join('；') || '无'}</p></details>)}</section>}
      {reviews.length > 0 && <details className="review-history-drawer"><summary>往日复盘<span>{reviews.length} 天 · 按日期打开已保存版本</span></summary><div><section className="review-card review-card--review-history"><div><span className="review-card__eyebrow">历史复盘</span><h2>按日期打开已保存版本</h2></div><div>{reviews.map((item) => {
        const version = activeTextVersion(item); const annotations = activeReviewAnnotations(item);
        const problems = annotations.filter((annotation) => annotation.type === 'problem').slice(0, 2).map((annotation) => version.text.slice(annotation.start, annotation.end));
        const solutions = annotations.filter((annotation) => annotation.type === 'solution').slice(0, 2).map((annotation) => version.text.slice(annotation.start, annotation.end));
        return <button type="button" key={item.id} className={item.reviewDate === reviewDate ? 'is-current' : ''} onClick={() => setReviewDate(item.reviewDate)}>{item.reviewDate}<span>{item.reviewStatus === 'completed' ? `完成 · v${item.completedVersions.length}` : '草稿'}</span>{problems.length > 0 && <small>问题：{problems.join('、')}</small>}{solutions.length > 0 && <small>调整：{solutions.join('、')}</small>}</button>;
      })}</div></section></div></details>}
      </>}
    </main>
  );
}
