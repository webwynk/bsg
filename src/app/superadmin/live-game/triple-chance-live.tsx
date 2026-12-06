"use client"

import { useState, useEffect, useCallback } from 'react'
import {
  getTripleChanceLiveAction,
  updateRtpAction,
  updateBonusMultiplierAction,
  applyBonusToCurrentRoundAction,
} from '../actions'
import { tcSecondsInto } from './triple-chance-live-logic'
import { TC_RTP_MAX, TC_RTP_MIN, TC_RTP_PRESETS, TC_RTP_STEP } from './triple-chance-rtp'
import { useLiveSync } from '@/hooks/use-live-sync'
import { LiveSyncBadge } from '@/components/live-sync-badge'
import { useRequestGeneration } from '@/hooks/use-request-generation'
import { formatCurrency } from '@/lib/utils'
import { ErrorBanner } from '@/components/error-banner'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import {
  RefreshCw,
  Clock,
  Loader2,
  Trophy,
  Sparkles,
  Search,
  Filter,
  ChevronLeft,
  ChevronRight,
  History,
  Settings2,
  Percent,
  Check,
} from 'lucide-react'
import { roundId, roundMatches } from '@/lib/round-id'

/**
 * Triple Chance tab of the Live Game page. Top to bottom: RTP Configuration
 * and Bonus Multiplier (This Round / Next Round) side by side; the round
 * banner (the round in progress, or the latest result when there is none);
 * the Recent Draw Stream (last 10 draws); and the draw ledger with search,
 * Won/Lost/No Bets filter, paging, and a per-player breakdown when a round
 * with bets is clicked.
 *
 * Layout restored on 2026-12-06 to the design from before commit 267375c
 * (2026-11-09), which had replaced it while moving this tab into its own file.
 * The same design is used by the Lucky Card, Spin2Win and Lucky 16 tabs. The
 * data side was not changed: one bundled read (getTripleChanceLiveAction)
 * every 3 s through useLiveSync, plus a local round clock (tcSecondsInto).
 */

interface PlayerBet {
  username: string
  total_stake: number
  total_payout: number
}

interface GameDraw {
  round_id: string
  round_number: number
  hand_id: string
  red: number
  green: number
  black: number
  result: string
  total_stake: number
  total_payout: number
  player_count: number
  outcome: 'WON' | 'LOST' | 'NO BETS'
  created_at: string
  player_bets: PlayerBet[]
  bonus_multiplier: number
}

interface ActiveRound {
  round_number: number
  round_id: string
  phase: string
  seconds_remaining: number
  seconds_into: number
  draw_at_second: number
  has_digits: boolean
  red: number | null
  green: number | null
  black: number | null
}

function CoinsSuffix() {
  return <span className="text-[9px] font-normal text-muted-foreground/60 ml-0.5">Coins</span>
}

/** "Just now" under 5 s, then "Xs ago", "Xm ago", "Xh ago". */
function relativeTimeLabel(diffSecs: number): string {
  if (diffSecs >= 3600) return `${Math.floor(diffSecs / 3600)}h ago`
  if (diffSecs >= 60) return `${Math.floor(diffSecs / 60)}m ago`
  if (diffSecs >= 5) return `${diffSecs}s ago`
  return 'Just now'
}

/** Red, green and black digit boxes with their labels, used by the round banner. */
function DigitBoxes({ red, green, black }: { red: number | null; green: number | null; black: number | null }) {
  return (
    <div className="flex items-center space-x-3 sm:space-x-4">
      <div className="flex flex-col items-center">
        <span className="text-[10px] font-extrabold uppercase text-muted-foreground mb-1">Red (1st)</span>
        <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-red-600/20 border-2 border-red-500 text-red-400 flex items-center justify-center text-xl sm:text-3xl font-black font-mono shadow-md">
          {red}
        </div>
      </div>

      <span className="text-muted-foreground/40 font-black text-2xl mt-4">+</span>

      <div className="flex flex-col items-center">
        <span className="text-[10px] font-extrabold uppercase text-muted-foreground mb-1">Green (2nd)</span>
        <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-emerald-600/20 border-2 border-emerald-500 text-emerald-400 flex items-center justify-center text-xl sm:text-3xl font-black font-mono shadow-md">
          {green}
        </div>
      </div>

      <span className="text-muted-foreground/40 font-black text-2xl mt-4">+</span>

      <div className="flex flex-col items-center">
        <span className="text-[10px] font-extrabold uppercase text-muted-foreground mb-1">Black (3rd)</span>
        <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-neutral-800 border-2 border-neutral-600 text-foreground flex items-center justify-center text-xl sm:text-3xl font-black font-mono shadow-md">
          {black}
        </div>
      </div>
    </div>
  )
}

export function TripleChanceLive() {
  const [latestDraws, setLatestDraws] = useState<GameDraw[]>([])
  const [activeRound, setActiveRound] = useState<ActiveRound | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [expandedDrawId, setExpandedDrawId] = useState<string | null>(null)
  const [nowTime, setNowTime] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [activeRoundFetchedAt, setActiveRoundFetchedAt] = useState<number>(0)

  // RTP Configuration & Bonus Multiplier.
  // rtpServer: game_config.rtp_percentage as last read from the server.
  // rtpDraft: the value the admin has dragged the slider to but not saved
  // yet; null = follow the server. Kept apart so the 3 s reload only updates
  // rtpServer and never moves the slider mid-drag -- before 2026-12-06 the
  // reload overwrote the slider, and Apply could then save the old value.
  // Same pattern as the Lucky Card tab.
  const [rtpServer, setRtpServer] = useState(96.5)
  const [rtpDraft, setRtpDraft] = useState<number | null>(null)
  const rtpValue = rtpDraft ?? rtpServer
  const [isSavingRtp, setIsSavingRtp] = useState(false)
  // The line shown under each control after a save: green on success, red
  // with the server's reason on failure (before 2026-12-06 a failed RTP or
  // Next Round save showed nothing). Same as the "This Round" message below.
  const [rtpMessage, setRtpMessage] = useState<string | null>(null)
  const [rtpIsError, setRtpIsError] = useState(false)
  const [bonusMultiplier, setBonusMultiplier] = useState(1)
  const [isSavingBonusMultiplier, setIsSavingBonusMultiplier] = useState(false)
  const [bonusMultiplierMessage, setBonusMultiplierMessage] = useState<string | null>(null)
  const [bonusMultiplierIsError, setBonusMultiplierIsError] = useState(false)

  // The round's current second, counted locally every second from the last
  // server read (getTripleChanceLiveAction's active_round.seconds_into plus
  // the time since it arrived) -- same clock as the round banner's "Xs until
  // draw". Drives the RTP / next-bonus lock countdown and the "This Round"
  // boost lock. Replaced the separate 2 s getActiveRoundTimingAction poll on
  // 2026-11-15 (dashboard server-call optimisation step 3).
  const roundSecondsInto = tcSecondsInto(activeRound?.seconds_into, activeRoundFetchedAt, nowTime)
  const displayCountdown = roundSecondsInto === null ? null : Math.max(0, Math.min(90, 90 - roundSecondsInto))
  const roundConfigLocked = displayCountdown !== null && displayCountdown <= 12

  // "This Round" boost
  const [currentRoundBonus, setCurrentRoundBonus] = useState<number | null>(null)
  const [currentRoundDrawn, setCurrentRoundDrawn] = useState(false)
  const [isSavingCurrentRoundBonus, setIsSavingCurrentRoundBonus] = useState(false)
  const [currentRoundBonusMessage, setCurrentRoundBonusMessage] = useState<string | null>(null)
  const [currentRoundBonusIsError, setCurrentRoundBonusIsError] = useState(false)
  const currentRoundLocked = currentRoundDrawn || (roundSecondsInto !== null && roundSecondsInto >= 75)

  // Table search & filter state
  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'WON' | 'LOST' | 'NO BETS'>('ALL')
  const [currentPage, setCurrentPage] = useState(1)
  const itemsPerPage = 8

  // Live second ticker
  useEffect(() => {
    const timer = setInterval(() => setNowTime(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const drawsRequest = useRequestGeneration()
  // One bundled read per refresh (getTripleChanceLiveAction): draws, current
  // round, current-round bonus/drawn state, RTP and next bonus. Returned (not
  // fire-and-forget) so useLiveSync's in-flight guard can skip a tick while
  // the previous one is still running.
  const loadDraws = useCallback(() => {
    const token = drawsRequest.nextGeneration()
    return getTripleChanceLiveAction().then((res) => {
      if (!drawsRequest.isCurrent(token)) return
      setIsLoading(false)
      setIsRefreshing(false)
      setLoadError(res.error)
      // A whole-read failure returns everything empty with an error -- keep
      // the last good screen instead of blanking it, as before.
      const loaded = !res.error || res.draws.length > 0 || res.active_round !== null
      if (loaded) {
        setLatestDraws(res.draws)
        setActiveRound(res.active_round)
        setActiveRoundFetchedAt(Date.now())
        setCurrentRoundBonus(res.current_round_bonus_multiplier)
        setCurrentRoundDrawn(res.current_round_drawn)
      }
      // Updates the server value only; an unsaved drag (rtpDraft) stays put.
      if (res.rtp) {
        setRtpServer(res.rtp)
      }
      if (res.bonus_multiplier) {
        setBonusMultiplier(res.bonus_multiplier)
      }
    }).catch((e) => {
      if (!drawsRequest.isCurrent(token)) return
      setIsLoading(false)
      setIsRefreshing(false)
      console.error('Error loading game draws:', e)
      setLoadError(e instanceof Error ? e.message : 'Could not load game draws.')
    })
  }, [drawsRequest])

  const { lastSyncedAt, tierMs, refresh } = useLiveSync(['rounds'], loadDraws, 'fast')

  const handleManualRefresh = () => {
    setIsRefreshing(true)
    refresh()
  }

  const handleApplyRtp = async (targetVal?: number) => {
    const valToApply = targetVal !== undefined ? targetVal : rtpValue
    setIsSavingRtp(true)
    setRtpMessage(null)
    const res = await updateRtpAction(valToApply)
    setIsSavingRtp(false)
    if (res.success) {
      // Saved: show it at once and let the slider follow the server again.
      setRtpServer(valToApply)
      setRtpDraft(null)
      setRtpIsError(false)
      setRtpMessage(`RTP updated to ${valToApply}%`)
      loadDraws()
      setTimeout(() => setRtpMessage(null), 2500)
    } else {
      // Not saved: the slider keeps the unsaved value so Apply can be retried.
      setRtpIsError(true)
      setRtpMessage(res.error ?? 'Could not update RTP.')
      setTimeout(() => setRtpMessage(null), 3500)
    }
  }

  const handleApplyBonusMultiplier = async (mult: 1 | 2 | 3 | 4) => {
    setIsSavingBonusMultiplier(true)
    setBonusMultiplierMessage(null)
    const res = await updateBonusMultiplierAction(mult)
    setIsSavingBonusMultiplier(false)
    if (res.success) {
      setBonusMultiplier(mult)
      setBonusMultiplierIsError(false)
      setBonusMultiplierMessage(`Bonus set to ${mult === 1 ? 'N (no bonus)' : mult + 'X'} — applies to the next round`)
      loadDraws()
      setTimeout(() => setBonusMultiplierMessage(null), 2500)
    } else {
      setBonusMultiplierIsError(true)
      setBonusMultiplierMessage(res.error ?? 'Could not update the bonus.')
      setTimeout(() => setBonusMultiplierMessage(null), 3500)
    }
  }

  const handleApplyBonusToCurrentRound = async (mult: 1 | 2 | 3 | 4) => {
    setIsSavingCurrentRoundBonus(true)
    setCurrentRoundBonusMessage(null)
    const res = await applyBonusToCurrentRoundAction(mult)
    setIsSavingCurrentRoundBonus(false)
    if (res.success) {
      setCurrentRoundBonus(res.bonus_multiplier)
      setCurrentRoundBonusIsError(false)
      setCurrentRoundBonusMessage(`Round ${roundId('TC', res.round_number ?? 0)} boosted to ${mult === 1 ? 'N (no bonus)' : mult + 'X'} — live now`)
    } else {
      setCurrentRoundBonusIsError(true)
      setCurrentRoundBonusMessage(res.error ?? 'Could not apply bonus.')
    }
    setTimeout(() => setCurrentRoundBonusMessage(null), 3500)
  }

  // Filtered draws for historical table
  const filteredDraws = latestDraws.filter(draw => {
    const matchesSearch =
      draw.result.toString().includes(searchQuery) ||
      roundMatches('TC', draw.round_number, searchQuery) ||
      (draw.player_bets ?? []).some(pb => pb.username.toLowerCase().includes(searchQuery.toLowerCase()))

    const matchesStatus =
      statusFilter === 'ALL' ||
      (statusFilter === 'WON' && draw.outcome === 'WON') ||
      (statusFilter === 'LOST' && draw.outcome === 'LOST') ||
      (statusFilter === 'NO BETS' && draw.outcome === 'NO BETS')

    return matchesSearch && matchesStatus
  })

  // Pagination
  const totalPages = Math.max(1, Math.ceil(filteredDraws.length / itemsPerPage))
  const paginatedDraws = filteredDraws.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage)

  // The header badge shows the boost that is live on the round in progress
  // when there is one, otherwise the bonus queued for the next round.
  const thisRoundBoosted = currentRoundBonus !== null && currentRoundBonus !== 1

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-black text-foreground">Triple Chance</h2>
          <LiveSyncBadge lastSyncedAt={lastSyncedAt} tierMs={tierMs} />
        </div>
        <button
          type="button"
          onClick={handleManualRefresh}
          disabled={isRefreshing}
          className="inline-flex items-center space-x-1.5 px-3 py-1.5 text-xs font-bold rounded-xl bg-secondary hover:bg-secondary/80 border border-border text-foreground transition-all cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      <ErrorBanner error={loadError} />

      {/* RTP Configuration & Bonus Multiplier. Both are pinned onto each
          round when it is created (get_current_round / tick_rounds), so the
          locks below are a courtesy and a change is safe at any second. */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card className="bg-card border-border/80 shadow-md rounded-2xl p-3.5 sm:p-4 space-y-3">
          <div className="flex items-center justify-between border-b border-border/60 pb-2.5">
            <div className="flex items-center space-x-2">
              <div className="p-1.5 rounded-lg bg-primary/10 text-primary border border-primary/20">
                <Settings2 className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-black text-foreground leading-tight">RTP Configuration</h3>
                <p className={`text-[10px] font-bold ${
                  rtpValue < 92 ? 'text-amber-500' : rtpValue <= 96.5 ? 'text-success-text' : rtpValue < 100 ? 'text-blue-400' : 'text-emerald-400'
                }`}>
                  {rtpValue < 92 ? 'Aggressive Yield' : rtpValue <= 96.5 ? 'Balanced (Recommended)' : rtpValue < 100 ? 'Player Friendly' : '100% Full Return'}
                </p>
              </div>
            </div>
            <span className="font-mono font-black text-amber-500 text-lg bg-amber-500/10 px-2 py-0.5 rounded-lg border border-amber-500/20">
              {rtpValue}%
            </span>
          </div>

          {isLoading ? (
            <div className="space-y-2 p-2 animate-pulse">
              <div className="h-4 bg-secondary/80 rounded w-full" />
              <div className="h-6 bg-secondary/60 rounded w-full" />
            </div>
          ) : (
            <div className="space-y-2.5">
              {rtpMessage && (
                <div className={`p-1.5 text-[11px] font-bold rounded-lg border flex items-center space-x-1.5 ${
                  rtpIsError
                    ? 'bg-danger-bg text-danger-text border-red-500/20'
                    : 'bg-success-bg text-success-text border-emerald-500/20'
                }`}>
                  {!rtpIsError && <Check className="h-3.5 w-3.5 shrink-0" />}
                  <span>{rtpMessage}</span>
                </div>
              )}

              {roundConfigLocked && (
                <div className="p-1.5 text-[11px] font-bold rounded-lg bg-amber-500/10 text-amber-500 border border-amber-500/20 flex items-center space-x-1.5">
                  <Clock className="h-3.5 w-3.5 shrink-0" />
                  <span>Locked — betting closes in {displayCountdown}s. Unlocks automatically when the next round starts.</span>
                </div>
              )}

              <div className="space-y-1">
                <Slider
                  value={[rtpValue]}
                  onValueChange={(val) => {
                    if (typeof val === 'number') {
                      setRtpDraft(val)
                    } else if (Array.isArray(val) && typeof val[0] === 'number') {
                      setRtpDraft(val[0])
                    }
                  }}
                  max={TC_RTP_MAX}
                  min={TC_RTP_MIN}
                  step={TC_RTP_STEP}
                  disabled={roundConfigLocked}
                  formatValue={(v) => `${v}%`}
                  className="w-full cursor-pointer disabled:opacity-50"
                />
                <div className="flex justify-between text-[9px] text-muted-foreground font-mono">
                  <span>{TC_RTP_MIN}%</span>
                  <span>{TC_RTP_MAX}%</span>
                </div>
              </div>

              {/* Quick buttons: one click saves that value at once. Disabled
                  while a save is running so one click can never send twice. */}
              <div className="flex items-center gap-1.5 overflow-x-auto table-scroll pb-1">
                {TC_RTP_PRESETS.map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => handleApplyRtp(val)}
                    disabled={isSavingRtp || roundConfigLocked}
                    className={`shrink-0 px-2.5 py-1 rounded-lg text-[10px] font-mono font-black transition-all cursor-pointer border disabled:opacity-50 disabled:cursor-not-allowed ${
                      Math.abs(rtpValue - val) < 0.01
                        ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                        : 'bg-secondary/40 text-muted-foreground border-border/60 hover:text-foreground hover:bg-secondary'
                    }`}
                  >
                    {val}%
                  </button>
                ))}
              </div>

              {/* Return / house-edge split of 100%. */}
              <div className="space-y-1">
                <div className="flex justify-between text-[9px] font-mono font-bold">
                  <span className="text-emerald-400">Return {rtpValue}%</span>
                  <span className="text-amber-400">Edge {(100 - rtpValue).toFixed(1)}%</span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-amber-500/20 overflow-hidden flex">
                  <div
                    className="h-full bg-emerald-500 transition-all duration-300 rounded-l-full"
                    style={{ width: `${rtpValue}%` }}
                  />
                  <div
                    className="h-full bg-amber-500 transition-all duration-300 rounded-r-full"
                    style={{ width: `${(100 - rtpValue).toFixed(1)}%` }}
                  />
                </div>
              </div>

              <Button
                onClick={() => handleApplyRtp()}
                disabled={isSavingRtp || roundConfigLocked}
                className="w-full h-8 font-extrabold text-xs cursor-pointer bg-primary text-primary-foreground hover:bg-primary/95 rounded-xl shadow-xs disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSavingRtp ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
                {isSavingRtp ? 'Saving Configuration...' : roundConfigLocked ? 'Locked Until Next Round' : 'Apply Configuration'}
              </Button>
            </div>
          )}
        </Card>

        <Card className="bg-card border-border/80 shadow-md rounded-2xl p-3.5 sm:p-4 space-y-3">
          <div className="flex items-center justify-between border-b border-border/60 pb-2.5">
            <div className="flex items-center space-x-2">
              <div className="p-1.5 rounded-lg bg-primary/10 text-primary border border-primary/20">
                <Percent className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-black text-foreground leading-tight">Bonus Multiplier</h3>
                <p className="text-[10px] text-muted-foreground">
                  {thisRoundBoosted ? 'Live now — this round is boosted.' : 'Promotional payout boost.'}
                </p>
              </div>
            </div>
            <span className="font-mono font-black text-amber-500 text-lg bg-amber-500/10 px-2 py-0.5 rounded-lg border border-amber-500/20">
              {thisRoundBoosted
                ? `${currentRoundBonus}X`
                : (bonusMultiplier === 1 ? 'N' : `${bonusMultiplier}X`)}
            </span>
          </div>

          {isLoading ? (
            <div className="space-y-3 p-2 animate-pulse">
              <div className="h-8 bg-secondary/60 rounded w-full" />
              <div className="h-8 bg-secondary/60 rounded w-full" />
            </div>
          ) : (
            <div className="space-y-3">
              {/* This Round: boosts the round already in progress
                  (applyBonusToCurrentRoundAction). Locked from second 75 or
                  once drawn; the database refuses after the draw anyway. */}
              <div className="space-y-1.5">
                <span className="text-[9px] font-bold uppercase tracking-wider text-muted-foreground block">
                  This Round
                </span>

                {currentRoundBonusMessage && (
                  <div className={`p-2 text-xs font-bold rounded-lg border flex items-center space-x-1.5 ${
                    currentRoundBonusIsError
                      ? 'bg-danger-bg text-danger-text border-red-500/20'
                      : 'bg-success-bg text-success-text border-emerald-500/20'
                  }`}>
                    {!currentRoundBonusIsError && <Check className="h-3.5 w-3.5 shrink-0" />}
                    <span>{currentRoundBonusMessage}</span>
                  </div>
                )}

                {currentRoundLocked && !currentRoundBonusMessage && (
                  <div className="p-2 text-xs font-bold rounded-lg bg-amber-500/10 text-amber-500 border border-amber-500/20 flex items-center space-x-1.5">
                    <Clock className="h-3.5 w-3.5 shrink-0" />
                    <span>{currentRoundDrawn ? 'This round has already been drawn.' : 'Locked — draw is close. Try again next round.'}</span>
                  </div>
                )}

                <div role="group" aria-label="Bonus for this round" className="flex items-center bg-secondary/40 border border-border/60 rounded-xl p-0.5 text-[10px] font-bold">
                  {([1, 2, 3, 4] as const).map((mult) => (
                    <button
                      key={mult}
                      type="button"
                      aria-pressed={currentRoundBonus === mult}
                      onClick={() => handleApplyBonusToCurrentRound(mult)}
                      disabled={isSavingCurrentRoundBonus || currentRoundLocked}
                      className={`flex-1 px-2.5 py-1.5 rounded-lg transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                        currentRoundBonus === mult
                          ? 'bg-primary text-primary-foreground font-black shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {mult === 1 ? 'N' : `${mult}X`}
                    </button>
                  ))}
                </div>
              </div>

              {/* Next Round: queued in game_config (updateBonusMultiplierAction)
                  and reset to N once a new round takes it. */}
              <div className="space-y-1.5">
                <span className="text-[9px] font-bold uppercase tracking-wider text-muted-foreground block">
                  Next Round
                </span>

                {bonusMultiplierMessage && (
                  <div className={`p-2 text-xs font-bold rounded-lg border flex items-center space-x-1.5 ${
                    bonusMultiplierIsError
                      ? 'bg-danger-bg text-danger-text border-red-500/20'
                      : 'bg-success-bg text-success-text border-emerald-500/20'
                  }`}>
                    {!bonusMultiplierIsError && <Check className="h-3.5 w-3.5 shrink-0" />}
                    <span>{bonusMultiplierMessage}</span>
                  </div>
                )}

                {roundConfigLocked && (
                  <div className="p-2 text-xs font-bold rounded-lg bg-amber-500/10 text-amber-500 border border-amber-500/20 flex items-center space-x-1.5">
                    <Clock className="h-3.5 w-3.5 shrink-0" />
                    <span>Locked — betting closes in {displayCountdown}s. Unlocks automatically when the next round starts.</span>
                  </div>
                )}

                <div role="group" aria-label="Bonus for the next round" className="flex items-center bg-secondary/40 border border-border/60 rounded-xl p-0.5 text-[10px] font-bold">
                  {([1, 2, 3, 4] as const).map((mult) => (
                    <button
                      key={mult}
                      type="button"
                      aria-pressed={bonusMultiplier === mult}
                      onClick={() => handleApplyBonusMultiplier(mult)}
                      disabled={isSavingBonusMultiplier || roundConfigLocked}
                      className={`flex-1 px-2.5 py-1.5 rounded-lg transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                        bonusMultiplier === mult
                          ? 'bg-primary text-primary-foreground font-black shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {mult === 1 ? 'N' : `${mult}X`}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </Card>
      </div>

      {/* Round banner: the round in progress (gold), or, when there is no
          round, the latest result (purple). get_current_round() reveals the
          digits only once betting has closed, so nothing leaks early. */}
      {(() => {
        if (activeRound) {
          const hasDigits = activeRound.has_digits
          const secondsUntilDraw = Math.max(0, activeRound.draw_at_second - (roundSecondsInto ?? activeRound.seconds_into))
          return (
            <div className="p-4 sm:p-6 rounded-2xl bg-gradient-to-r from-amber-950/20 via-card to-background border border-amber-500/40 space-y-4 shadow-lg">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="px-3 py-1 text-[10px] font-black uppercase tracking-wider rounded-md bg-amber-500/20 text-amber-400 border border-amber-500/30 flex items-center space-x-1.5 animate-pulse">
                    <Sparkles className="h-3.5 w-3.5 text-amber-400" />
                    <span>
                      {hasDigits
                        ? `⚡ God Mode Outcome Revealed (Round ${roundId('TC', activeRound.round_number)})`
                        : `⚡ Waiting for Winning Number (Round ${roundId('TC', activeRound.round_number)})`}
                    </span>
                  </span>
                  {/* rounds.phase is 'betting', 'drawing' or 'settled'
                      (rounds_phase_check). */}
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 text-[9px] font-bold rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    {activeRound.phase === 'settled' ? 'Settled' : activeRound.phase === 'drawing' ? 'Drawing...' : 'Betting Phase (Live)'}
                  </span>
                </div>

                <div className="flex items-center space-x-1.5 text-xs font-mono font-bold text-amber-400 bg-amber-500/10 px-3 py-1.5 rounded-xl border border-amber-500/20 shrink-0">
                  <Clock className="h-4 w-4" />
                  <span>{hasDigits ? 'Winning number selected' : `${secondsUntilDraw}s until draw`}</span>
                </div>
              </div>

              {hasDigits ? (
                <div className="flex items-center justify-between flex-wrap gap-3 pt-1">
                  <DigitBoxes red={activeRound.red} green={activeRound.green} black={activeRound.black} />
                  <div className="flex flex-col items-start sm:items-end">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider text-muted-foreground">3-Digit Pre-Result</span>
                    <div className="text-3xl sm:text-5xl font-black font-mono tracking-widest text-amber-400 bg-amber-500/10 px-4 py-1.5 rounded-2xl border border-amber-500/30 mt-1">
                      {`${activeRound.red}${activeRound.green}${activeRound.black}`}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3 py-3 px-4 rounded-2xl bg-amber-500/5 border border-amber-500/20 w-full flex-wrap">
                  <Loader2 className="h-5 w-5 text-amber-400 animate-spin shrink-0" />
                  <span className="text-sm font-bold text-foreground">
                    Waiting for the winning number to be selected...
                  </span>
                </div>
              )}
            </div>
          )
        }

        const latest = latestDraws.length > 0 ? latestDraws[0] : null
        if (!latest) return null
        const drawTime = latest.created_at ? new Date(latest.created_at).getTime() : 0
        const diffSecs = Math.max(0, Math.floor((nowTime - drawTime) / 1000))

        return (
          <div className="p-4 sm:p-6 rounded-2xl bg-gradient-to-r from-purple-950/30 via-card to-background border border-purple-500/30 space-y-4 shadow-inner">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <span className="px-3 py-1 text-[10px] font-black uppercase tracking-wider rounded-md bg-amber-500/20 text-amber-400 border border-amber-500/30 animate-pulse flex items-center space-x-1.5">
                <Trophy className="h-3.5 w-3.5 text-amber-400" />
                <span>🏆 Latest Winning Result (Just Completed)</span>
              </span>
              <div className="flex items-center space-x-1.5 text-xs font-mono font-bold text-amber-400 bg-amber-500/10 px-3 py-1.5 rounded-xl border border-amber-500/20">
                <Clock className="h-4 w-4" />
                <span>{relativeTimeLabel(diffSecs)}</span>
              </div>
            </div>

            <div className="flex items-center justify-between flex-wrap gap-3 pt-1">
              <DigitBoxes red={latest.red} green={latest.green} black={latest.black} />
              <div className="flex flex-col items-start sm:items-end">
                <span className="text-[10px] font-extrabold uppercase tracking-wider text-muted-foreground">3-Digit Result</span>
                <div className="text-3xl sm:text-5xl font-black font-mono tracking-widest text-primary bg-primary/10 px-4 py-1.5 rounded-2xl border border-primary/30 mt-1">
                  {latest.result}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 pt-3 border-t border-purple-500/20 text-xs sm:text-sm">
              <div>
                <span className="text-muted-foreground font-semibold block text-[10px]">Round ID:</span>
                <span className="font-extrabold font-mono text-foreground">{roundId('TC', latest.round_number)}</span>
              </div>
              <div>
                <span className="text-muted-foreground font-semibold block text-[10px]">Wagered:</span>
                <span className="font-extrabold font-mono text-foreground">{formatCurrency(latest.total_stake)}<CoinsSuffix /></span>
              </div>
              <div>
                <span className="text-muted-foreground font-semibold block text-[10px]">Net Payout:</span>
                <span className={`font-extrabold font-mono ${latest.total_payout > 0 ? 'text-emerald-400' : 'text-muted-foreground'}`}>
                  {latest.total_payout > 0 ? <>+{formatCurrency(latest.total_payout)}</> : '0'}<CoinsSuffix />
                </span>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Recent Draw Stream: the 10 newest draws as compact chips. */}
      {latestDraws.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black uppercase tracking-wider text-muted-foreground flex items-center space-x-1.5">
              <Sparkles className="h-3.5 w-3.5 text-primary" />
              <span>Recent Draw Stream (Last 10 Rounds)</span>
            </span>
            <span className="text-[10px] text-muted-foreground font-mono">Live Feed</span>
          </div>
          <div className="flex items-center gap-2 overflow-x-auto pb-2 table-scroll">
            {latestDraws.slice(0, 10).map(draw => {
              const drawTime = draw.created_at ? new Date(draw.created_at).getTime() : nowTime
              const diffSecs = Math.max(0, Math.floor((nowTime - drawTime) / 1000))
              return (
                <div
                  key={draw.round_id}
                  className="px-3 py-2 rounded-xl bg-card border border-border/80 shrink-0 flex items-center space-x-2.5 text-xs font-mono shadow-xs hover:border-primary/40 transition-colors"
                >
                  <span className="text-[10px] text-muted-foreground font-semibold">{relativeTimeLabel(diffSecs)}</span>
                  <div className="flex items-center space-x-1 font-bold">
                    <span className="text-red-400">{draw.red}</span>
                    <span className="text-muted-foreground/50 text-[10px]">•</span>
                    <span className="text-emerald-400">{draw.green}</span>
                    <span className="text-muted-foreground/50 text-[10px]">•</span>
                    <span className="text-foreground">{draw.black}</span>
                  </div>
                  <span className="font-extrabold text-primary bg-primary/10 px-2 py-0.5 rounded-lg text-xs border border-primary/20">
                    {draw.result}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Draw ledger: the last 20 draws, searchable and filterable. Clicking
          a round with bets shows each player's stake and payout. */}
      <div className="bg-card rounded-2xl border border-border overflow-hidden shadow-xs space-y-4 p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-border/60 pb-3">
          <div className="flex items-center space-x-2">
            <History className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-extrabold tracking-tight text-foreground">Complete Game Draw Ledger</h3>
            <span className="text-[10px] text-muted-foreground font-semibold bg-secondary px-2 py-0.5 rounded-full">
              {filteredDraws.length} Records
            </span>
          </div>

          <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
            <div className="relative flex-1 sm:w-48">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <input
                type="text"
                placeholder="Search outcome or player..."
                aria-label="Search the draw ledger"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value)
                  setCurrentPage(1)
                }}
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-secondary/50 border border-border rounded-xl focus:outline-none focus:border-primary font-medium"
              />
            </div>

            <div className="flex items-center space-x-1 bg-secondary/50 p-1 rounded-xl border border-border">
              <Filter className="h-3 w-3 text-muted-foreground ml-1" />
              {(['ALL', 'WON', 'LOST', 'NO BETS'] as const).map(option => (
                <button
                  key={option}
                  type="button"
                  onClick={() => { setStatusFilter(option); setCurrentPage(1) }}
                  className={`px-2 py-0.5 text-[10px] font-bold rounded-lg transition-all ${
                    statusFilter === option
                      ? option === 'WON' ? 'bg-emerald-500 text-white'
                        : option === 'LOST' ? 'bg-amber-500 text-white'
                        : option === 'NO BETS' ? 'bg-secondary text-foreground border border-border'
                        : 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {option === 'ALL' ? 'All' : option === 'WON' ? 'Won' : option === 'LOST' ? 'Lost' : 'No Bets'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Desktop table */}
        <div className="hidden sm:block overflow-x-auto">
          <table className="w-full text-left text-xs font-mono">
            <thead>
              <tr className="border-b border-border/60 text-muted-foreground text-[10px] uppercase font-bold tracking-wider">
                <th className="py-2.5 px-3">Timestamp</th>
                <th className="py-2.5 px-3">Round ID</th>
                <th className="py-2.5 px-3">Bonus</th>
                <th className="py-2.5 px-3">Digits (R • G • B)</th>
                <th className="py-2.5 px-3">Wagered</th>
                <th className="py-2.5 px-3 text-right">Net Payout</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {isLoading ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-muted-foreground text-xs font-sans">
                    <Loader2 className="h-5 w-5 animate-spin mx-auto mb-2 text-primary" />
                    Loading game draws...
                  </td>
                </tr>
              ) : paginatedDraws.length > 0 ? (
                paginatedDraws.flatMap(draw => {
                  const formattedTime = draw.created_at ? new Date(draw.created_at).toLocaleString('en-IN', {
                    timeZone: 'Asia/Kolkata',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    day: '2-digit',
                    month: 'short',
                  }) : '—'
                  const isExpanded = expandedDrawId === draw.round_id
                  const hasMultiple = draw.player_bets && draw.player_bets.length > 0

                  return [
                    <tr
                      key={draw.round_id}
                      onClick={() => hasMultiple && setExpandedDrawId(isExpanded ? null : draw.round_id)}
                      className={`hover:bg-secondary/40 transition-colors ${hasMultiple ? 'cursor-pointer' : ''} ${isExpanded ? 'bg-secondary/30' : ''}`}
                    >
                      <td className="py-2.5 px-3 text-muted-foreground text-[11px] font-sans">{formattedTime}</td>
                      <td className="py-2.5 px-3 font-bold text-foreground font-sans">
                        <span className="flex items-center space-x-1.5">
                          <span>{roundId('TC', draw.round_number)}</span>
                          {hasMultiple && (
                            <span className="text-[10px] text-primary bg-primary/10 px-1.5 py-0.5 rounded font-mono shrink-0">
                              {isExpanded ? '▲ Hide' : '▼ Details'}
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        {/* This round's own pinned bonus multiplier (Issue #100). */}
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-black ${
                          draw.bonus_multiplier === 1
                            ? 'text-muted-foreground bg-secondary/40 border border-border/60'
                            : 'text-amber-400 bg-amber-500/10 border border-amber-500/20'
                        }`}>
                          {draw.bonus_multiplier === 1 ? 'N' : `${draw.bonus_multiplier}X`}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="flex items-center space-x-1.5 font-bold text-xs">
                          <span className="text-red-400 bg-red-500/10 px-1.5 py-0.5 rounded border border-red-500/20">{draw.red}</span>
                          <span className="text-muted-foreground/40">•</span>
                          <span className="text-emerald-400 bg-emerald-500/10 px-1.5 py-0.5 rounded border border-emerald-500/20">{draw.green}</span>
                          <span className="text-muted-foreground/40">•</span>
                          <span className="text-foreground bg-secondary px-1.5 py-0.5 rounded border border-border">{draw.black}</span>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-foreground font-semibold">{formatCurrency(draw.total_stake)}<CoinsSuffix /></td>
                      <td className={`py-2.5 px-3 text-right font-extrabold ${draw.total_payout > 0 ? 'text-emerald-400' : 'text-muted-foreground'}`}>
                        {draw.total_payout > 0 ? <>+{formatCurrency(draw.total_payout)}</> : '0'}<CoinsSuffix />
                      </td>
                    </tr>,
                    isExpanded && hasMultiple && (
                      <tr key={`${draw.round_id}-expanded`} className="bg-secondary/20 border-b border-border/40">
                        <td colSpan={6} className="p-3">
                          <div className="bg-background/90 rounded-xl p-3 border border-border/60 space-y-2">
                            <div className="text-[11px] font-bold text-primary flex items-center justify-between border-b border-border/40 pb-1.5">
                              <span>Participating Player Breakdown ({draw.player_bets.length} Players)</span>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs font-sans">
                              {draw.player_bets.map((pb, idx) => (
                                <div key={idx} className="flex items-center justify-between bg-secondary/40 px-2.5 py-1.5 rounded-lg border border-border/30">
                                  <span className="font-bold text-foreground">@{pb.username}</span>
                                  <div className="flex items-center space-x-2 text-[11px] font-mono">
                                    <span className="text-muted-foreground">Bet: {formatCurrency(pb.total_stake)}<CoinsSuffix /></span>
                                    <span className={pb.total_payout > 0 ? 'text-emerald-400 font-extrabold' : 'text-muted-foreground'}>
                                      {pb.total_payout > 0 ? <>+{formatCurrency(pb.total_payout)}</> : '0'}<CoinsSuffix />
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        </td>
                      </tr>
                    ),
                  ]
                })
              ) : (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-muted-foreground text-xs font-sans">
                    No game draws match your filter criteria.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Phone list (< 640px) */}
        <div className="block sm:hidden space-y-2.5">
          {isLoading ? (
            <div className="p-6 text-center text-muted-foreground text-xs">
              <Loader2 className="h-5 w-5 animate-spin mx-auto mb-2 text-primary" />
              Loading game draws...
            </div>
          ) : paginatedDraws.length > 0 ? (
            paginatedDraws.map(draw => {
              const isExpanded = expandedDrawId === draw.round_id
              const hasMultiple = draw.player_bets && draw.player_bets.length > 0

              return (
                <div
                  key={draw.round_id}
                  onClick={() => hasMultiple && setExpandedDrawId(isExpanded ? null : draw.round_id)}
                  className={`p-3 rounded-xl bg-secondary/30 border border-border/80 space-y-2 text-xs ${hasMultiple ? 'cursor-pointer' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1">
                      <span className="font-bold text-foreground text-[10px] font-mono break-all">{roundId('TC', draw.round_number)}</span>
                      {hasMultiple && (
                        <span className="text-[10px] text-primary bg-primary/10 px-1.5 py-0.5 rounded font-mono shrink-0">
                          {isExpanded ? '▲ Hide' : '▼ Details'}
                        </span>
                      )}
                    </div>
                    <span className="font-extrabold bg-primary/10 px-2 py-0.5 rounded text-xs border border-primary/20 shrink-0 font-mono">
                      <span className="text-red-400">{draw.red}</span>
                      <span className="text-emerald-400">{draw.green}</span>
                      <span className="text-foreground">{draw.black}</span>
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-[11px]">
                    <div className="flex items-center space-x-1.5 font-mono font-bold">
                      {/* This round's own pinned bonus multiplier (Issue #100). */}
                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-black shrink-0 ${
                        draw.bonus_multiplier === 1
                          ? 'text-muted-foreground bg-secondary/40 border border-border/60'
                          : 'text-amber-400 bg-amber-500/10 border border-amber-500/20'
                      }`}>
                        {draw.bonus_multiplier === 1 ? 'N' : `${draw.bonus_multiplier}X`}
                      </span>
                      <span className="text-red-400">{draw.red}</span>
                      <span className="text-muted-foreground/40">•</span>
                      <span className="text-emerald-400">{draw.green}</span>
                      <span className="text-muted-foreground/40">•</span>
                      <span className="text-foreground">{draw.black}</span>
                    </div>
                    <span className={`font-extrabold ${draw.total_payout > 0 ? 'text-emerald-400' : 'text-muted-foreground'}`}>
                      {draw.total_payout > 0 ? <>+{formatCurrency(draw.total_payout)}</> : '0'}<CoinsSuffix />
                    </span>
                  </div>

                  {isExpanded && hasMultiple && (
                    <div className="pt-2 border-t border-border/40 space-y-1.5">
                      <div className="text-[10px] font-bold text-primary">Participating Players ({draw.player_bets.length})</div>
                      {draw.player_bets.map((pb, idx) => (
                        <div key={idx} className="flex items-center justify-between bg-background/80 p-2 rounded-lg border border-border/40 text-[11px]">
                          <span className="font-bold text-foreground">@{pb.username}</span>
                          <div className="flex items-center space-x-2 font-mono">
                            <span className="text-muted-foreground">Bet: {formatCurrency(pb.total_stake)}<CoinsSuffix /></span>
                            <span className={pb.total_payout > 0 ? 'text-emerald-400 font-extrabold' : 'text-muted-foreground'}>
                              {pb.total_payout > 0 ? <>+{formatCurrency(pb.total_payout)}</> : '0'}<CoinsSuffix />
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })
          ) : (
            <div className="p-4 text-center text-muted-foreground text-xs">
              No game draws found.
            </div>
          )}
        </div>

        {/* Pagination Controls */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between pt-2 border-t border-border/60 text-xs">
            <span className="text-muted-foreground font-medium text-[11px]">
              Page {currentPage} of {totalPages}
            </span>
            <div className="flex items-center space-x-1">
              <button
                type="button"
                aria-label="Previous page"
                onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                disabled={currentPage === 1}
                className="p-1.5 rounded-lg bg-secondary border border-border text-foreground hover:bg-secondary/80 disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Next page"
                onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                disabled={currentPage === totalPages}
                className="p-1.5 rounded-lg bg-secondary border border-border text-foreground hover:bg-secondary/80 disabled:opacity-40 cursor-pointer"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
