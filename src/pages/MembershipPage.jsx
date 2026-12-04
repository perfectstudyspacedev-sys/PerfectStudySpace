import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate, Link, useOutletContext } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { api } from '../lib/api'
import { formatCurrency, formatDate, getMultiMonthDiscount, pendingCashbackTotal, todayISO, openWhatsApp, DEFAULT_WELCOME_TEMPLATE, REFERRAL_OPTIONS, renewalInfo, isNotStartedYet, isFutureStartRegistration, shiftDate } from '../lib/utils'
import PaymentModeSelector, { isSplitValid } from '../components/PaymentModeSelector'
import RenewalKindBanner from '../components/RenewalKindBanner'
import PendingSignupsPanel from '../components/PendingSignupsPanel'
import ConfirmDialog from '../components/ConfirmDialog'
import IdPhotoPicker from '../components/IdPhotoPicker'
import IdProofViewer from '../components/IdProofViewer'
import { buildStudyReportMessage, validateStudyReportRange, STUDY_REPORT_MAX_DAYS, STUDY_REPORT_DEFAULT_DAYS } from '../lib/studyReport'
import { DEV_MODE } from '../lib/devMode'

// Fallback packages — used only until live rates are fetched from fee_config (Branch Settings)
const DEFAULT_TEMP_PACKAGES = [
  { hours: 2, fee: 500 }, { hours: 3, fee: 650 }, { hours: 4, fee: 800 },
  { hours: 5, fee: 1000 }, { hours: 6, fee: 1250 }, { hours: 8, fee: 1500 },
]
const DEFAULT_PERM_PACKAGES = [
  { hours: 12, fee: 2100 }, { hours: 13, fee: 2200 }, { hours: 14, fee: 2300 },
  { hours: 15, fee: 2400 }, { hours: 24, fee: 2500 },
]

// ── Active Members tab ─────────────────────────────────────────────────────
function ActiveMembersTab({ branchId, tempPackages, permPackages }) {
  const navigate = useNavigate()
  const [members, setMembers] = useState([])
  const [loading, setLoading] = useState(true)
  const [actionLoading, setActionLoading] = useState(null)
  const [search, setSearch] = useState('')
  const [pillFilter, setPillFilter] = useState(null)
  const [renewModal, setRenewModal] = useState(null)
  const [renewCategory, setRenewCategory] = useState('temporary')
  const [renewHoursPerDay, setRenewHoursPerDay] = useState(4) // number for a package, or the string 'custom'
  const [renewCustomAmount, setRenewCustomAmount] = useState('')
  const [renewCustomWeekdayHours, setRenewCustomWeekdayHours] = useState('')
  const [renewCustomWeekendHours, setRenewCustomWeekendHours] = useState('')
  const [renewMonths, setRenewMonths] = useState(1) // number, or the string 'custom' for a custom day count
  const [renewCustomDays, setRenewCustomDays] = useState('')
  const [renewCustomDaysAmount, setRenewCustomDaysAmount] = useState('')
  const [renewStartDate, setRenewStartDate] = useState(todayISO())
  const [renewPayMode, setRenewPayMode] = useState({ mode: 'cash', cashAmount: '', upiAmount: '' })
  const [renewPayType, setRenewPayType] = useState('full')
  const [renewAdvance, setRenewAdvance] = useState('')
  const [renewError, setRenewError] = useState('')
  const [closeModal, setCloseModal] = useState(null)
  const [closeSummary, setCloseSummary] = useState(null)
  const [closeLoading, setCloseLoading] = useState(false)
  const [closePayMode, setClosePayMode] = useState('cash')
  const [withholdLockerDeposit, setWithholdLockerDeposit] = useState(false)
  const [waiveOverstayCharge, setWaiveOverstayCharge] = useState(false)
  const [waiveReason, setWaiveReason] = useState('')
  const [cashbackNotice, setCashbackNotice] = useState(null)
  const [settlementNotice, setSettlementNotice] = useState(null)
  const [waLoadingId, setWaLoadingId] = useState(null)
  const [reportDialog, setReportDialog] = useState(null)
  const [onHoldNotice, setOnHoldNotice] = useState(null)

  const load = useCallback(async () => {
    if (!branchId) return
    setLoading(true)
    try {
      const data = await api('list_active_memberships', { branchId })
      setMembers(data.members ?? [])
    } catch (e) { console.error(e) }
    finally { setLoading(false) }
  }, [branchId])

  useEffect(() => { load() }, [load])

  // Keep the selected hours-per-day valid whenever the renewal category changes
  useEffect(() => {
    if (!renewModal || renewHoursPerDay === 'custom') return
    const pkgs = renewCategory === 'permanent' ? permPackages : tempPackages
    if (pkgs.length && !pkgs.some(p => p.hours === renewHoursPerDay)) {
      setRenewHoursPerDay(pkgs[0].hours)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renewCategory, renewModal])

  // Auto-prorate the custom-day renewal amount from the selected plan's monthly rate
  // whenever the day count changes — staff can still freely edit the amount afterward.
  useEffect(() => {
    if (renewMonths !== 'custom') return
    const days = Number(renewCustomDays) || 0
    const pkgs = renewCategory === 'permanent' ? permPackages : tempPackages
    const pkg = pkgs.find(p => p.hours === renewHoursPerDay) ?? pkgs[0]
    const monthlyFee = renewHoursPerDay === 'custom' ? (Number(renewCustomAmount) || 0) : (pkg?.fee ?? 0)
    if (days > 0 && monthlyFee > 0) {
      setRenewCustomDaysAmount(String(Math.round((monthlyFee / 30) * days)))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renewCustomDays, renewMonths, renewHoursPerDay, renewCustomAmount, renewCategory])

  // 💬 opens a popup asking for the period; the report for those dates then opens in WhatsApp.
  const openReportDialog = (m) => {
    const today = todayISO()
    setReportDialog({ m, from: shiftDate(today, -STUDY_REPORT_DEFAULT_DAYS), to: today, error: '' })
  }

  const sendAttendanceWhatsApp = async () => {
    if (!reportDialog) return
    const { m, from, to } = reportDialog
    const problem = validateStudyReportRange(from, to, todayISO())
    if (problem) return setReportDialog((d) => ({ ...d, error: problem }))
    setWaLoadingId(m.membership_id)
    setReportDialog((d) => ({ ...d, error: '' }))
    try {
      const { bookings } = await api('get_student_study_report', { studentId: m.student_id, dateFrom: from, dateTo: to })
      openWhatsApp(m.student_phone, buildStudyReportMessage({ name: m.student_name, bookings: bookings ?? [], from, to }))
      setReportDialog(null)
    } catch (err) {
      setReportDialog((d) => (d ? { ...d, error: err.message || 'Could not load attendance details. Please try again.' } : d))
    } finally {
      setWaLoadingId(null)
    }
  }

  const handleHold = async (membershipId) => {
    setActionLoading(membershipId + ':hold')
    try {
      await api('pause_membership', { membershipId })
      load()
    } catch { /* ignore */ }
    finally { setActionLoading(null) }
  }

  const handleResume = async (membershipId, studentId) => {
    setActionLoading(membershipId + ':resume')
    try {
      await api('resume_membership', { membershipId })
      load()
    } catch (err) {
      // A permanent membership whose cabin was released while on hold needs one picked —
      // that picker only lives on the student's profile page, so send staff there instead
      // of failing silently.
      if (err.message?.toLowerCase().includes('cabin') && studentId) {
        window.alert(`${err.message.replace(/\.$/, '')}. Opening their profile to pick one.`)
        navigate(`/students/${studentId}`)
      } else {
        window.alert(err.message)
      }
    }
    finally { setActionLoading(null) }
  }

  const openRenewModal = (m) => {
    // Same rule the server enforces — checked here too so staff aren't sent through the whole
    // form only to be refused at the end.
    if (m.is_paused) return setOnHoldNotice(m.student_name)
    const wasCustomPlan = m.hours_per_day_weekend != null
    const renewal = renewalInfo(m.end_date)
    setRenewModal({
      membershipId: m.membership_id, studentName: m.student_name,
      pendingCashbacks: m.pending_cashbacks ?? (m.pending_cashback ? [m.pending_cashback] : []),
      overtimeDue: Number(m.unbilled_overtime_due) || 0,
      renewal, endDate: m.end_date,
    })
    setRenewCategory(m.category)
    setRenewHoursPerDay(wasCustomPlan ? 'custom' : m.hours_per_day)
    setRenewCustomAmount(wasCustomPlan ? String(m.monthly_fee) : '')
    setRenewCustomWeekdayHours(wasCustomPlan ? String(m.hours_per_day) : '')
    setRenewCustomWeekendHours(wasCustomPlan ? String(m.hours_per_day_weekend) : '')
    setRenewMonths(1)
    setRenewCustomDays('')
    setRenewCustomDaysAmount('')
    setRenewStartDate(renewal.startDate)
    setRenewPayMode({ mode: 'cash', cashAmount: '', upiAmount: '' })
    setRenewPayType('full')
    setRenewAdvance('')
    setRenewError('')
  }

  const openCloseModal = async (membershipId, studentName) => {
    setCloseModal({ membershipId, studentName })
    setCloseSummary(null)
    setClosePayMode('cash')
    setWithholdLockerDeposit(false)
    setWaiveOverstayCharge(false)
    setWaiveReason('')
    try {
      const summary = await api('get_membership_closure_summary', { membershipId })
      setCloseSummary(summary)
    } catch { /* ignore */ }
  }

  // Withholding the deposit removes it from what's owed back to the student, which shifts
  // the net settlement — recomputed here so the confirm button and payment-mode gating
  // reflect the checkbox instantly, without a second round trip to the server.
  const closeEffectiveNetAmount = closeSummary
    ? closeSummary.netAmount
      + (withholdLockerDeposit ? closeSummary.lockerDepositRefund : 0)
      - (waiveOverstayCharge ? closeSummary.overstayCharge : 0)
    : 0

  const confirmClose = async () => {
    if (!closeModal) return
    setCloseLoading(true)
    try {
      const res = await api('close_membership', {
        membershipId: closeModal.membershipId,
        paymentMode: closeEffectiveNetAmount > 0 ? closePayMode : undefined,
        withholdLockerDeposit: withholdLockerDeposit || undefined,
        waiveOverstayCharge: waiveOverstayCharge || undefined,
        waiveReason: waiveOverstayCharge ? waiveReason.trim() : undefined,
      })
      setCloseModal(null)
      if (res.refundAmount > 0) {
        setSettlementNotice(res)
      }
      load()
    } catch (err) {
      window.alert(err.message)
    } finally {
      setCloseLoading(false)
    }
  }

  const handleRenewSubmit = async () => {
    if (!renewModal) return
    const renewIsCustomPlan = renewHoursPerDay === 'custom'
    const renewIsCustomDays = renewMonths === 'custom'
    if (renewIsCustomPlan && !(Number(renewCustomAmount) > 0)) return setRenewError('Enter a valid custom amount')
    if (renewIsCustomPlan && !(Number(renewCustomWeekdayHours) > 0)) return setRenewError('Enter valid weekday hours')
    if (renewIsCustomDays && !(Number(renewCustomDays) > 0)) return setRenewError('Enter a valid number of days')
    if (renewIsCustomDays && !(Number(renewCustomDaysAmount) > 0)) return setRenewError('Enter a valid amount collected')
    const renewAmountNow = renewPayType === 'partial' ? renewAdvanceNum : renewPayType === 'pending' ? 0 : renewTotal
    // An empty Partial advance used to be sent as null — which renew_membership treats as a
    // Full payment, recording the whole fee as collected.
    if (renewPayType === 'partial' && !(renewAdvanceNum > 0)) return setRenewError('Enter the advance amount being paid now, or choose Pay Later')
    if (renewAmountNow > 0 && !isSplitValid(renewPayMode, renewAmountNow)) return setRenewError('Cash + UPI must add up to the amount paid now')
    setActionLoading(renewModal.membershipId + ':renew')
    setRenewError('')
    try {
      const res = await api('renew_membership', {
        membershipId: renewModal.membershipId,
        category: renewCategory,
        hoursPerDay: renewIsCustomPlan ? Number(renewCustomWeekdayHours) : renewHoursPerDay,
        monthsPaid: renewIsCustomDays ? undefined : renewMonths,
        paymentMode: renewPayMode.mode,
        cashAmount: renewPayMode.cashAmount, upiAmount: renewPayMode.upiAmount,
        advanceAmount: renewPayType === 'partial' ? renewAdvanceNum : renewPayType === 'pending' ? 0 : null,
        // Explicit true/false, not `|| undefined` — the backend falls back to the expiring
        // membership's own custom-ness when this is omitted (so an old caller that never
        // sent it still works), but that means collapsing false into undefined here would
        // silently ignore staff explicitly switching a custom plan back to a fixed package.
        isCustomPlan: renewIsCustomPlan,
        customAmount: renewIsCustomPlan ? Number(renewCustomAmount) : undefined,
        weekendHours: renewIsCustomPlan ? (Number(renewCustomWeekendHours) || Number(renewCustomWeekdayHours)) : undefined,
        isCustomDays: renewIsCustomDays || undefined,
        customDays: renewIsCustomDays ? Number(renewCustomDays) : undefined,
        customDaysAmount: renewIsCustomDays ? Number(renewCustomDaysAmount) : undefined,
        startDate: renewStartDate || undefined,
        expectedTotal: renewTotal,
      })
      setRenewModal(null)
      if (res.cashbackApplied || res.overtimeCharged) {
        setCashbackNotice({ amount: res.cashbackApplied, overtimeCharged: res.overtimeCharged })
      }
      load()
    } catch (err) {
      setRenewError(err.message)
    } finally { setActionLoading(null) }
  }

  const today = todayISO()

  const filtered = (search.trim()
    ? members.filter(m =>
        m.student_name?.toLowerCase().includes(search.toLowerCase()) ||
        m.student_phone?.includes(search))
    : members
  ).filter(m => {
    if (!pillFilter) return true
    if (pillFilter === 'expired') return m.end_date < today
    if (pillFilter === 'active') return m.end_date >= today
    return m.end_date >= today && m.category === pillFilter
  }).sort((a, b) => {
    // expired first, then by end_date
    const aExp = a.end_date < today
    const bExp = b.end_date < today
    if (aExp && !bExp) return -1
    if (!aExp && bExp) return 1
    return a.end_date.localeCompare(b.end_date)
  })

  const expiringSoon = members.filter(m => {
    if (m.end_date < today) return false
    const daysLeft = Math.ceil((new Date(m.end_date) - new Date()) / 86_400_000)
    return daysLeft <= 7
  })

  // Compute renewal fee for the renewal modal — plan (category/hours) is editable at renewal time
  const renewIsCustomPlan = renewHoursPerDay === 'custom'
  const renewIsCustomDays = renewMonths === 'custom'
  const renewPlanLocked = renewModal?.renewal?.kind === 'early'
  const renewPackages = renewCategory === 'permanent' ? permPackages : tempPackages
  const renewPkg = renewPackages.find(p => p.hours === renewHoursPerDay) ?? renewPackages[0]
  const renewMonthlyFee = renewIsCustomPlan ? (Number(renewCustomAmount) || 0) : (renewPkg?.fee ?? 0)
  const renewDiscount = renewIsCustomDays ? 0 : getMultiMonthDiscount(renewMonths)
  const renewGross = renewIsCustomDays ? (Number(renewCustomDaysAmount) || 0) : renewMonthlyFee * renewMonths
  const renewBeforeCashback = renewGross * (1 - renewDiscount / 100)
  // Same total renew_membership charges: every pending cashback off, unbilled Pay Later
  // overtime on. A Full payment is recorded at the backend's figure, so this must match it.
  const renewCashbackAmount = pendingCashbackTotal(renewModal?.pendingCashbacks, renewBeforeCashback)
  const renewOvertimeDue = renewModal?.overtimeDue ?? 0
  const renewTotal = renewBeforeCashback - renewCashbackAmount + renewOvertimeDue
  const renewAdvanceNum = Number(renewAdvance) || 0
  const renewRemaining = renewPayType === 'partial' ? Math.max(renewTotal - renewAdvanceNum, 0) : 0

  return (
    <>
    <div className="card">
      {/* Expiry reminder banner — stays up for the entire final week of validity */}
      {expiringSoon.length > 0 && (
        <div style={{ marginBottom: '1rem', background: 'rgba(255,150,0,0.07)', border: '1px solid rgba(255,150,0,0.3)', borderRadius: 6, padding: '0.65rem 1rem' }}>
          <span style={{ color: '#ffaa44', fontWeight: 700, fontSize: '0.85rem' }}>
            ⚠ {expiringSoon.length} membership{expiringSoon.length > 1 ? 's' : ''} expiring within 7 days. Remind them to renew:
          </span>
          <span style={{ color: 'var(--text-muted)', fontSize: '0.82rem', marginLeft: 8 }}>
            {expiringSoon.map(m => m.student_name).join(', ')}
          </span>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
        <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center' }}>
          {[
            { key: 'active', label: 'Active', count: members.filter(m => m.end_date >= today).length, color: '#4ade80', bg: 'rgba(74,222,128,0.08)', border: 'rgba(74,222,128,0.25)' },
            { key: 'temporary', label: 'Temporary', count: members.filter(m => m.end_date >= today && m.category === 'temporary').length, color: 'var(--accent)', bg: 'rgba(255,215,0,0.08)', border: 'rgba(255,215,0,0.25)' },
            { key: 'permanent', label: 'Permanent', count: members.filter(m => m.end_date >= today && m.category === 'permanent').length, color: '#a78bfa', bg: 'rgba(167,139,250,0.08)', border: 'rgba(167,139,250,0.25)' },
            { key: 'expired', label: 'Pending (Expired)', count: members.filter(m => m.end_date < today).length, color: '#ff8888', bg: 'rgba(255,60,60,0.08)', border: 'rgba(255,60,60,0.25)' },
          ].map(({ key, label, count, color, bg, border }) => (
            <button
              key={key}
              type="button"
              onClick={() => setPillFilter(f => f === key ? null : key)}
              style={{
                padding: '2px 10px', borderRadius: 20, fontSize: '0.78rem', fontWeight: 700, background: bg, color, cursor: 'pointer',
                border: `1px solid ${pillFilter === key ? color : border}`,
                boxShadow: pillFilter === key ? `0 0 0 1px ${color}` : 'none',
              }}
            >
              {count} {label}
            </button>
          ))}
          {pillFilter && (
            <button type="button" onClick={() => setPillFilter(null)} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: '0.75rem', cursor: 'pointer' }}>
              ✕ Clear filter
            </button>
          )}
        </div>
        <input
          placeholder="Search name / phone…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ padding: '0.4rem 0.6rem', background: '#141414', border: '1px solid #333', borderRadius: 4, color: 'var(--text)', fontFamily: 'inherit', fontSize: '0.85rem', width: 200 }}
        />
      </div>

      {loading ? <p>Loading…</p> : filtered.length === 0 ? (
        <p style={{ color: 'var(--text-muted)' }}>No memberships found.</p>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Student</th>
              <th>Plan</th>
              <th>Expires</th>
              <th>Days Left</th>
              <th>Balance</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map(m => {
              const isExpired = m.end_date < today
              const daysLeft = Math.ceil((new Date(m.end_date) - new Date()) / 86_400_000)
              const expiringSoonRow = !isExpired && daysLeft <= 7
              return (
                <tr key={m.membership_id} className={isExpired ? 'row-overdue' : expiringSoonRow ? 'row-expiring-soon' : ''}>
                  <td>
                    <Link to={`/students/${m.student_id}`} style={{ color: isExpired ? '#ff8888' : 'var(--accent)' }}>{m.student_name}</Link>
                    <div className="mono" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{m.student_phone}</div>
                  </td>
                  <td>
                    <span style={{ fontSize: '0.85rem' }} className="cap">{m.category} · {m.hours_per_day}h/day</span>
                    {m.cabin_no && <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Cabin {m.cabin_no}</div>}
                  </td>
                  <td className="mono" style={{ fontSize: '0.85rem', color: isExpired ? '#ff8888' : undefined }}>
                    {formatDate(m.end_date)}
                    {isExpired && (
                      <div style={{ color: '#ff6b6b', fontSize: '0.7rem', fontWeight: 700 }}>EXPIRED</div>
                    )}
                    {isNotStartedYet(m) && (
                      <div data-testid="renewed-early" style={{ color: '#4ade80', fontSize: '0.7rem', fontWeight: 700 }}>
                        {isFutureStartRegistration(m) ? 'Starts' : 'Renewed early · starts'} {formatDate(m.start_date)}
                      </div>
                    )}
                  </td>
                  <td className="mono" style={{ fontSize: '0.85rem', fontWeight: 700, color: isExpired ? '#ff6b6b' : expiringSoonRow ? '#ffaa44' : undefined }}>
                    {isExpired ? `${Math.abs(daysLeft)}d ago` : `${daysLeft}d`}
                  </td>
                  <td>
                    {m.fee_due > 0 ? (
                      <span style={{ color: '#ff8c42', fontWeight: 700, fontSize: '0.85rem' }}>
                        {formatCurrency(m.fee_due)}
                      </span>
                    ) : (
                      <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>—</span>
                    )}
                  </td>
                  <td>
                    {isExpired ? (
                      <span style={{ padding: '2px 8px', borderRadius: 4, fontSize: '0.75rem', fontWeight: 700, background: 'rgba(255,60,60,0.15)', color: '#ff8888' }}>
                        EXPIRED
                      </span>
                    ) : m.is_paused ? (
                      <span style={{ padding: '2px 8px', borderRadius: 4, fontSize: '0.75rem', fontWeight: 700, background: 'rgba(255,150,0,0.15)', color: '#ffaa44' }}>
                        ON HOLD
                      </span>
                    ) : (
                      <span style={{ padding: '2px 8px', borderRadius: 4, fontSize: '0.75rem', fontWeight: 700, background: 'rgba(74,222,128,0.15)', color: '#4ade80' }}>
                        ACTIVE
                      </span>
                    )}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      {isExpired ? (
                        <>
                          <button
                            type="button"
                            style={{ padding: '0.3rem 0.7rem', fontSize: '0.8rem', background: 'rgba(255,215,0,0.08)', border: '1px solid rgba(255,215,0,0.4)', color: 'var(--accent)', borderRadius: 999, cursor: 'pointer', fontWeight: 600 }}
                            disabled={actionLoading === m.membership_id + ':renew'}
                            onClick={() => openRenewModal(m)}
                          >↺ Renew</button>
                          <button
                            type="button"
                            style={{ padding: '0.3rem 0.7rem', fontSize: '0.8rem', background: 'rgba(255,60,60,0.08)', border: '1px solid rgba(255,60,60,0.4)', color: '#ff8888', borderRadius: 999, cursor: 'pointer', fontWeight: 600 }}
                            disabled={actionLoading === m.membership_id + ':close'}
                            onClick={() => openCloseModal(m.membership_id, m.student_name)}
                          >✕ Quit</button>
                        </>
                      ) : (
                        <>
                          {expiringSoonRow && (
                            <button
                              type="button"
                              style={{ padding: '0.3rem 0.7rem', fontSize: '0.8rem', background: 'rgba(255,215,0,0.08)', border: '1px solid rgba(255,215,0,0.4)', color: 'var(--accent)', borderRadius: 999, cursor: 'pointer', fontWeight: 600 }}
                              disabled={actionLoading === m.membership_id + ':renew'}
                              onClick={() => openRenewModal(m)}
                            >↺ Renew</button>
                          )}
                          {m.is_paused ? (
                            <button
                              type="button" className="btn btn-primary"
                              style={{ padding: '0.3rem 0.7rem', fontSize: '0.8rem' }}
                              disabled={actionLoading === m.membership_id + ':resume'}
                              onClick={() => handleResume(m.membership_id, m.student_id)}
                            >▶ Resume</button>
                          ) : (
                            <button
                              type="button"
                              style={{ padding: '0.3rem 0.7rem', fontSize: '0.8rem', background: 'rgba(255,150,0,0.08)', border: '1px solid rgba(255,150,0,0.4)', color: '#ffaa44', borderRadius: 999, cursor: 'pointer', fontWeight: 600 }}
                              disabled={actionLoading === m.membership_id + ':hold'}
                              onClick={() => handleHold(m.membership_id)}
                            >⏸ Hold</button>
                          )}
                        </>
                      )}
                      {m.student_phone && (
                        <button
                          type="button"
                          title="Send attendance details via WhatsApp"
                          style={{ padding: '0.3rem 0.6rem', fontSize: '0.8rem', background: 'rgba(74,222,128,0.08)', border: '1px solid rgba(74,222,128,0.4)', color: '#4ade80', borderRadius: 999, cursor: 'pointer', fontWeight: 600 }}
                          disabled={waLoadingId === m.membership_id}
                          onClick={() => openReportDialog(m)}
                        >{waLoadingId === m.membership_id ? '…' : '💬'}</button>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>

      {/* Renew modal */}
      {renewModal && (
        <div className="modal-overlay" onClick={() => setRenewModal(null)}>
          <div className="modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <h2>Renew Membership</h2>
            <p style={{ color: 'var(--text-muted)', marginBottom: '0.75rem' }}>{renewModal.studentName}</p>
            <RenewalKindBanner renewal={renewModal.renewal} endDate={renewModal.endDate} />

            <div className="form-group">
              <label>Plan</label>
              <select value={renewCategory} disabled={renewPlanLocked} onChange={(e) => setRenewCategory(e.target.value)}>
                <option value="temporary">Temporary (floating seat)</option>
                <option value="permanent">Permanent (fixed cabin)</option>
              </select>
            </div>

            <div className="form-group">
              <label>Hours per Day</label>
              <select value={renewHoursPerDay} disabled={renewPlanLocked} onChange={(e) => setRenewHoursPerDay(e.target.value === 'custom' ? 'custom' : Number(e.target.value))}>
                {renewPackages.map(p => (
                  <option key={p.hours} value={p.hours}>{p.hours} hrs/day · {formatCurrency(p.fee)}/mo</option>
                ))}
                <option value="custom">Custom Plan</option>
              </select>
              {renewPlanLocked && (
                <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
                  Early renewals keep the same plan. Use Change Plan once the new period starts.
                </p>
              )}
            </div>
            {renewIsCustomPlan && (
              <div className="form-group">
                <label>Custom Plan Details</label>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  <input
                    type="number" min={0} placeholder="Amount Collected (₹/mo)"
                    value={renewCustomAmount} onChange={(e) => setRenewCustomAmount(e.target.value)}
                  />
                  <input
                    type="number" min={0} step={0.5} placeholder="Weekday Hours" disabled={renewPlanLocked}
                    value={renewCustomWeekdayHours} onChange={(e) => setRenewCustomWeekdayHours(e.target.value)}
                  />
                  <input
                    type="number" min={0} step={0.5} placeholder="Weekend Hours (defaults to weekday if left blank)" disabled={renewPlanLocked}
                    value={renewCustomWeekendHours} onChange={(e) => setRenewCustomWeekendHours(e.target.value)}
                  />
                </div>
              </div>
            )}

            <div className="form-group">
              <label>Months</label>
              <select value={renewMonths} onChange={(e) => setRenewMonths(e.target.value === 'custom' ? 'custom' : Number(e.target.value))}>
                {[1, 2, 3, 6].map(m => (
                  <option key={m} value={m}>{m} month{m > 1 ? 's' : ''}{getMultiMonthDiscount(m) ? ` (${getMultiMonthDiscount(m)}% off)` : ''}</option>
                ))}
                <option value="custom">Custom (enter number of days)</option>
              </select>
            </div>
            {renewIsCustomDays && (
              <div className="form-group">
                <label>Custom Duration</label>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  <input
                    type="number" min={1} placeholder="Number of Days"
                    value={renewCustomDays} onChange={(e) => setRenewCustomDays(e.target.value)}
                  />
                  <input
                    type="number" min={0} placeholder="Amount collected (₹), filled in automatically"
                    value={renewCustomDaysAmount} onChange={(e) => setRenewCustomDaysAmount(e.target.value)}
                  />
                </div>
              </div>
            )}

            <div className="form-group">
              <label>Start Date</label>
              {renewModal.renewal.fixed ? (
                <p className="mono" style={{ fontSize: '0.9rem' }}>{formatDate(renewStartDate)} <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>(fixed: the day after the current plan ends)</span></p>
              ) : (
                <input type="date" value={renewStartDate} min={renewModal.renewal.minStart} max={renewModal.renewal.maxStart} onChange={(e) => setRenewStartDate(e.target.value)} />
              )}
            </div>

            {renewPayType !== 'pending' && (
              <div className="form-group">
                <label>Payment Mode</label>
                <PaymentModeSelector
                  value={renewPayMode} onChange={setRenewPayMode}
                  total={renewPayType === 'partial' ? renewAdvanceNum : renewTotal}
                />
              </div>
            )}

            <div className="form-group">
              <label>Payment Type</label>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                {[{ value: 'full', label: 'Full' }, { value: 'partial', label: 'Partial' }, { value: 'pending', label: 'Pay Later' }].map(({ value, label }) => (
                  <button key={value} type="button" onClick={() => setRenewPayType(value)}
                    style={{ flex: 1, padding: '0.5rem', border: `1px solid ${renewPayType === value ? 'var(--accent)' : '#333'}`, borderRadius: 999, background: renewPayType === value ? 'rgba(255,215,0,0.08)' : '#141414', color: renewPayType === value ? 'var(--accent)' : 'var(--text-muted)', cursor: 'pointer', fontWeight: 600, fontSize: '0.85rem' }}
                  >{label}</button>
                ))}
              </div>
            </div>

            {renewPayType === 'partial' && (
              <div className="form-group">
                <label>Advance Amount (₹)</label>
                <input type="number" value={renewAdvance} onChange={(e) => setRenewAdvance(e.target.value)} placeholder="Amount paid now" min={0} max={renewTotal} />
              </div>
            )}

            <div className="card" style={{ marginBottom: '1rem', background: 'rgba(255,215,0,0.05)' }}>
              {(renewCashbackAmount > 0 || renewOvertimeDue > 0) && (
                <p className="mono" style={{ color: 'var(--text-muted)' }}>Renewal: {formatCurrency(renewBeforeCashback)}</p>
              )}
              {renewCashbackAmount > 0 && (
                <p className="mono" style={{ color: '#4ade80' }}>Cashback applied: -{formatCurrency(renewCashbackAmount)}</p>
              )}
              {renewOvertimeDue > 0 && (
                <p className="mono" style={{ color: '#ff8888' }}>Unbilled overtime: +{formatCurrency(renewOvertimeDue)}</p>
              )}
              <p className="mono">Total: {formatCurrency(renewTotal)}</p>
              {renewPayType === 'pending' && (
                <p className="mono" style={{ color: 'var(--accent)', fontWeight: 700 }}>Remaining to be paid: {formatCurrency(renewTotal)}</p>
              )}
              {renewPayType === 'partial' && renewAdvanceNum > 0 && (
                <>
                  <p className="mono" style={{ color: '#4ade80' }}>Paid now: {formatCurrency(renewAdvanceNum)}</p>
                  <p className="mono" style={{ color: 'var(--accent)', fontWeight: 700 }}>Remaining to be paid: {formatCurrency(renewRemaining)}</p>
                </>
              )}
            </div>

            {renewError && <p className="error-msg">{renewError}</p>}

            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setRenewModal(null)}>Cancel</button>
              <button type="button" className="btn btn-primary"
                disabled={actionLoading === renewModal.membershipId + ':renew'}
                onClick={handleRenewSubmit}
              >Confirm Renewal</button>
            </div>
          </div>
        </div>
      )}

      {/* Quit membership — permanently ends it; blocks until membership + locker dues are cleared */}
      {closeModal && (
        <div className="modal-overlay" onClick={() => setCloseModal(null)}>
          <div className="modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <h2>Quit Membership · {closeModal.studentName}</h2>

            {!closeSummary ? (
              <p>Checking final settlement…</p>
            ) : (
              <>
                {closeSummary.planChanges?.length > 0 && (
                  <div className="card" style={{ marginBottom: '1rem', background: 'rgba(255,255,255,0.03)' }}>
                    <h3 style={{ fontSize: '0.9rem', marginBottom: '0.5rem' }}>Plans Taken This Membership</h3>
                    {closeSummary.planChanges.map(p => (
                      <p key={p.id} className="mono" style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                        <span className="cap">{p.old_category}</span> {p.old_hours_per_day}h/day → <span className="cap">{p.new_category}</span> {p.new_hours_per_day}h/day
                        {' '}({formatDate(p.created_at)})
                      </p>
                    ))}
                  </div>
                )}

                <div className="card" style={{ marginBottom: '1rem', background: 'rgba(255,215,0,0.05)' }}>
                  <h3 style={{ color: 'var(--accent)', fontSize: '0.9rem', marginBottom: '0.5rem' }}>Owed to the Business</h3>
                  <p className="mono" style={{ fontSize: '0.85rem' }}>Membership: {formatCurrency(closeSummary.membershipDue)}</p>
                  {closeSummary.locker && <p className="mono" style={{ fontSize: '0.85rem' }}>Locker rent: {formatCurrency(closeSummary.lockerDue)}</p>}
                  {closeSummary.foodPassOwed > 0 && <p className="mono" style={{ fontSize: '0.85rem' }}>Food Pass shortfall: {formatCurrency(closeSummary.foodPassOwed)}</p>}
                  {closeSummary.unpaidFoodTotal > 0 && <p className="mono" style={{ fontSize: '0.85rem' }}>Unpaid food bills: {formatCurrency(closeSummary.unpaidFoodTotal)}</p>}
                  {closeSummary.overtimeDue > 0 && <p className="mono" style={{ fontSize: '0.85rem' }}>Overtime ({closeSummary.overtimeMinutes}m): {formatCurrency(closeSummary.overtimeDue)}</p>}
                  {closeSummary.overstayDays > 0 && (
                    <p className="mono" style={{ fontSize: '0.85rem', textDecoration: waiveOverstayCharge ? 'line-through' : 'none', color: waiveOverstayCharge ? 'var(--text-muted)' : undefined }}>
                      Overstay: last visit {formatDate(closeSummary.lastVisitDate)} → {closeSummary.overstayDays} day{closeSummary.overstayDays === 1 ? '' : 's'} × {formatCurrency(closeSummary.overstayDailyRate)} = {formatCurrency(closeSummary.overstayCharge)}
                    </p>
                  )}
                  {closeSummary.overstayDays === 0 && closeSummary.planEndDate < todayISO() && (
                    <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>No check-ins since the plan ended, so no overstay charge.</p>
                  )}
                  <p className="mono" style={{ fontWeight: 700, marginTop: '0.3rem' }}>
                    Total: {formatCurrency(closeSummary.totalOwed - (waiveOverstayCharge ? closeSummary.overstayCharge : 0))}
                  </p>
                </div>

                {closeSummary.overstayDays > 0 && (
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', marginBottom: '1rem', fontSize: '0.82rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox" checked={waiveOverstayCharge}
                      onChange={(e) => setWaiveOverstayCharge(e.target.checked)}
                      style={{ marginTop: '0.15rem' }}
                    />
                    <span>Waive the overstay charge of {formatCurrency(closeSummary.overstayCharge)} ({closeSummary.overstayDays} day{closeSummary.overstayDays === 1 ? '' : 's'} after the plan ended).</span>
                  </label>
                )}
                {closeSummary.overstayDays > 0 && waiveOverstayCharge && (
                  <div className="form-group">
                    <label>Reason for waiving (required)</label>
                    <input
                      data-testid="close-waive-reason"
                      value={waiveReason} maxLength={300}
                      onChange={(e) => setWaiveReason(e.target.value)}
                      placeholder="e.g. was unwell, owner approved"
                    />
                  </div>
                )}

                <div className="card" style={{ marginBottom: '1rem', background: 'rgba(74,222,128,0.05)' }}>
                  <h3 style={{ color: '#4ade80', fontSize: '0.9rem', marginBottom: '0.5rem' }}>Owed Back to the Student</h3>
                  {closeSummary.lockerDepositRefund > 0 && (
                    <p className="mono" style={{ fontSize: '0.85rem', textDecoration: withholdLockerDeposit ? 'line-through' : 'none', color: withholdLockerDeposit ? 'var(--text-muted)' : undefined }}>
                      Locker deposit: {formatCurrency(closeSummary.lockerDepositRefund)}
                    </p>
                  )}
                  {closeSummary.foodPassRefund > 0 && <p className="mono" style={{ fontSize: '0.85rem' }}>Food Pass balance: {formatCurrency(closeSummary.foodPassRefund)}</p>}
                  {closeSummary.cashbackAmount > 0 && <p className="mono" style={{ fontSize: '0.85rem' }}>Unredeemed cashback: {formatCurrency(closeSummary.cashbackAmount)}</p>}
                  {closeSummary.totalCredit <= 0 && <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>Nothing owed back.</p>}
                  <p className="mono" style={{ fontWeight: 700, marginTop: '0.3rem' }}>
                    Total: {formatCurrency(closeSummary.totalCredit - (withholdLockerDeposit ? closeSummary.lockerDepositRefund : 0))}
                  </p>
                </div>

                {closeSummary.lockerDepositRefund > 0 && (
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', marginBottom: '1rem', fontSize: '0.82rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox" checked={withholdLockerDeposit}
                      onChange={(e) => setWithholdLockerDeposit(e.target.checked)}
                      style={{ marginTop: '0.15rem' }}
                    />
                    <span>Keep the locker deposit instead of refunding it (for example, if the locker is damaged).</span>
                  </label>
                )}

                <div className="card" style={{ marginBottom: '1rem', background: 'rgba(255,255,255,0.03)' }}>
                  {closeEffectiveNetAmount > 0 ? (
                    <p className="mono" style={{ fontWeight: 700, fontSize: '1.05rem', color: 'var(--accent)' }}>
                      Collect {formatCurrency(closeEffectiveNetAmount)} from the student
                    </p>
                  ) : closeEffectiveNetAmount < 0 ? (
                    <p className="mono" style={{ fontWeight: 700, fontSize: '1.05rem', color: '#4ade80' }}>
                      Pay back {formatCurrency(-closeEffectiveNetAmount)} to the student
                    </p>
                  ) : (
                    <p className="mono" style={{ fontWeight: 700, fontSize: '1.05rem', color: '#4ade80' }}>
                      Fully settled. Nothing to collect or refund.
                    </p>
                  )}
                </div>

                {closeEffectiveNetAmount > 0 && (
                  <div className="form-group">
                    <label>Payment Mode</label>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      {[{ value: 'cash', label: 'Cash' }, { value: 'upi', label: 'UPI' }].map(({ value, label }) => (
                        <button key={value} type="button" onClick={() => setClosePayMode(value)}
                          style={{ flex: 1, padding: '0.5rem', border: `1px solid ${closePayMode === value ? 'var(--accent)' : '#333'}`, borderRadius: 999, background: closePayMode === value ? 'rgba(255,215,0,0.08)' : '#141414', color: closePayMode === value ? 'var(--accent)' : 'var(--text-muted)', cursor: 'pointer', fontWeight: 600 }}
                        >{label}</button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setCloseModal(null)}>Cancel</button>
              <button
                type="button" className="btn btn-primary"
                disabled={!closeSummary || closeLoading || (waiveOverstayCharge && closeSummary.overstayDays > 0 && !waiveReason.trim())}
                onClick={confirmClose}
              >
                {closeLoading ? 'Quitting…'
                  : closeEffectiveNetAmount > 0 ? `Collect ${formatCurrency(closeEffectiveNetAmount)} & Quit`
                  : closeEffectiveNetAmount < 0 ? `Pay Back ${formatCurrency(-closeEffectiveNetAmount)} & Quit`
                  : 'Confirm Quit'}
              </button>
            </div>
          </div>
        </div>
      )}

      {reportDialog && (
        <ConfirmDialog
          title="Send study report" testId="study-report-dialog" confirmLabel="Open WhatsApp"
          busy={waLoadingId === reportDialog.m.membership_id}
          onConfirm={sendAttendanceWhatsApp} onCancel={() => setReportDialog(null)}
        >
          <p style={{ marginBottom: '0.75rem' }}>
            Study report for <strong style={{ color: 'var(--text)' }}>{reportDialog.m.student_name}</strong>. Choose the dates to cover (up to {STUDY_REPORT_MAX_DAYS} days).
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <div className="form-group" style={{ flex: '1 1 140px', marginBottom: '0.5rem' }}>
              <label htmlFor="report-from">Start date</label>
              <input
                id="report-from" type="date" value={reportDialog.from} max={reportDialog.to || todayISO()}
                onChange={(e) => setReportDialog((d) => ({ ...d, from: e.target.value, error: '' }))}
              />
            </div>
            <div className="form-group" style={{ flex: '1 1 140px', marginBottom: '0.5rem' }}>
              <label htmlFor="report-to">End date</label>
              <input
                id="report-to" type="date" value={reportDialog.to} min={reportDialog.from || undefined} max={todayISO()}
                onChange={(e) => setReportDialog((d) => ({ ...d, to: e.target.value, error: '' }))}
              />
            </div>
          </div>
          {reportDialog.error && <p className="error-msg" data-testid="study-report-error">{reportDialog.error}</p>}
        </ConfirmDialog>
      )}

      {onHoldNotice && (
        <ConfirmDialog title="Membership on hold" testId="on-hold-dialog" onConfirm={() => setOnHoldNotice(null)}>
          {onHoldNotice}'s membership is on hold. Resume it from their profile before renewing.
        </ConfirmDialog>
      )}

      {cashbackNotice && (
        <div className="modal-overlay" onClick={() => setCashbackNotice(null)}>
          <div className="modal" style={{ maxWidth: 400 }} onClick={(e) => e.stopPropagation()}>
            <h2>Renewal Settled</h2>
            {cashbackNotice.amount > 0 && (
              <div className="card" style={{ margin: '1rem 0', background: 'rgba(255,215,0,0.05)' }}>
                <p className="mono" style={{ color: 'var(--accent)', fontSize: '1.2rem', fontWeight: 700 }}>
                  🎁 {formatCurrency(cashbackNotice.amount)}
                </p>
                <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
                  A pending cashback was applied as a discount on this renewal.
                </p>
              </div>
            )}
            {cashbackNotice.overtimeCharged > 0 && (
              <div className="card" style={{ margin: '1rem 0', background: 'rgba(255,60,60,0.06)' }}>
                <p className="mono" style={{ color: '#ff8888', fontSize: '1.2rem', fontWeight: 700 }}>
                  ⏱ {formatCurrency(cashbackNotice.overtimeCharged)}
                </p>
                <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
                  Accumulated overtime was added to this renewal's bill.
                </p>
              </div>
            )}
            <div className="modal-actions">
              <button type="button" className="btn btn-primary" onClick={() => setCashbackNotice(null)}>Got it</button>
            </div>
          </div>
        </div>
      )}

      {settlementNotice && (
        <div className="modal-overlay" onClick={() => setSettlementNotice(null)}>
          <div className="modal" style={{ maxWidth: 400 }} onClick={(e) => e.stopPropagation()}>
            <h2>Refund Due</h2>
            <div className="card" style={{ margin: '1rem 0', background: 'rgba(74,222,128,0.05)' }}>
              <p className="mono" style={{ color: '#4ade80', fontSize: '1.3rem', fontWeight: 700 }}>
                {formatCurrency(settlementNotice.refundAmount)}
              </p>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginTop: '0.5rem' }}>
                Pay this back to the student now. It covers
                {settlementNotice.lockerDepositRefund > 0 && ` their ${formatCurrency(settlementNotice.lockerDepositRefund)} locker deposit`}
                {settlementNotice.lockerDepositRefund > 0 && settlementNotice.foodPassRefund > 0 && ','}
                {settlementNotice.foodPassRefund > 0 && ` their ${formatCurrency(settlementNotice.foodPassRefund)} unused Food Pass balance`}
                {(settlementNotice.lockerDepositRefund > 0 || settlementNotice.foodPassRefund > 0) && settlementNotice.cashbackAmount > 0 && ','}
                {settlementNotice.cashbackAmount > 0 && ` their ${formatCurrency(settlementNotice.cashbackAmount)} unredeemed cashback`}
                {' '}minus anything they still owed.
              </p>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-primary" onClick={() => setSettlementNotice(null)}>Got it</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// ── New Membership form ────────────────────────────────────────────────────
function NewMembershipForm({ branchId, onCreated, tempPackages, permPackages, signups }) {
  const navigate = useNavigate()
  const { isOwner, isAdmin } = useAuth()
  // SSP A1 — the self sign-up currently loaded into this form (this staff member holds its lock).
  const [activeSignup, setActiveSignup] = useState(null)
  const [signupBusyId, setSignupBusyId] = useState(null)
  const [signupError, setSignupError] = useState('')
  const [denyTarget, setDenyTarget] = useState(null)
  const activeSignupRef = useRef(null)
  const formTopRef = useRef(null)
  // Aadhaar photos (056): required unless the sign-up brought them or the student has them on file.
  const [idFront, setIdFront] = useState(null)
  const [idBack, setIdBack] = useState(null)
  const [idViewer, setIdViewer] = useState(null)
  const [idViewError, setIdViewError] = useState('')
  const [idViewBusy, setIdViewBusy] = useState(false)
  // Admin switch (one for all branches): are the photos required at the desk? Treated as
  // required until the server says otherwise; the server checks it again on submit.
  const [idSetting, setIdSetting] = useState({ required: true, updatedAt: null, updatedBy: null })
  const [idSettingSaving, setIdSettingSaving] = useState(false)
  const [idSettingMsg, setIdSettingMsg] = useState('')
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [emergencyContact, setEmergencyContact] = useState('')
  const [referralSource, setReferralSource] = useState('')
  const [course, setCourse] = useState('')
  const [category, setCategory] = useState('temporary')
  const [hoursPerDay, setHoursPerDay] = useState(4) // number for a package, or the string 'custom'
  const [customAmount, setCustomAmount] = useState('')
  const [customWeekdayHours, setCustomWeekdayHours] = useState('')
  const [customWeekendHours, setCustomWeekendHours] = useState('')
  const [monthsPaid, setMonthsPaid] = useState(1) // number, or the string 'custom' for a custom day count
  const [customDays, setCustomDays] = useState('')
  const [customDaysAmount, setCustomDaysAmount] = useState('')
  const [startDate, setStartDate] = useState(todayISO())
  const [paymentMode, setPaymentMode] = useState({ mode: 'cash', cashAmount: '', upiAmount: '' })
  const [paymentType, setPaymentType] = useState('full')
  const [advanceAmount, setAdvanceAmount] = useState('')
  const [withLocker, setWithLocker] = useState(false)
  const [lockerNo, setLockerNo] = useState('')
  const [lockerStatus, setLockerStatus] = useState(null)
  const [freeDesks, setFreeDesks] = useState([])
  const [deskId, setDeskId] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [receipt, setReceipt] = useState(null)
  const [waSent, setWaSent] = useState(false)
  // Shared across every staff member's device (app_settings row) rather than per-browser
  // localStorage — an owner/admin edit here is what everyone's "Create Membership" sends.
  const [waTemplate, setWaTemplate] = useState('')
  const [waTemplateDraft, setWaTemplateDraft] = useState('')
  const [waTemplateSaving, setWaTemplateSaving] = useState(false)
  const [waTemplateMsg, setWaTemplateMsg] = useState('')

  useEffect(() => {
    api('get_id_proof_setting').then(setIdSetting).catch(() => {})
  }, [])

  const saveIdSetting = async (required) => {
    setIdSettingSaving(true)
    setIdSettingMsg('')
    try {
      setIdSetting(await api('update_id_proof_setting', { required }))
      setIdSettingMsg(required ? 'Saved. Staff must add the photos at every registration.' : 'Saved. Photos are optional for staff at the desk.')
    } catch (e) {
      setIdSettingMsg(e.message)
    } finally {
      setIdSettingSaving(false)
    }
  }

  useEffect(() => {
    api('get_welcome_template').then(({ value }) => {
      setWaTemplate(value)
      setWaTemplateDraft(value)
    }).catch(() => {})
  }, [])

  const saveWaTemplate = async () => {
    setWaTemplateSaving(true)
    setWaTemplateMsg('')
    try {
      await api('update_welcome_template', { value: waTemplateDraft })
      setWaTemplate(waTemplateDraft)
      setWaTemplateMsg('Saved. All staff now use this message.')
    } catch (e) {
      setWaTemplateMsg(e.message)
    } finally {
      setWaTemplateSaving(false)
    }
  }

  useEffect(() => {
    if (!branchId) return
    api('get_locker_status', { branchId })
      .then(setLockerStatus)
      .catch(() => setLockerStatus(null))
  }, [branchId])

  // Free cabins for the permanent-category picker. Refetched every time the category flips
  // back to permanent so a cabin taken by another staff member in the meantime disappears
  // from the list rather than failing at submit. Any previously picked cabin that's no longer
  // free is cleared, so a stale selection can't be silently submitted.
  useEffect(() => {
    if (!branchId || category !== 'permanent') return
    let cancelled = false
    api('list_transfer_desks', { branchId })
      .then(({ desks }) => {
        if (cancelled) return
        const available = desks ?? []
        setFreeDesks(available)
        setDeskId(prev => (available.some(d => d.id === prev) ? prev : ''))
      })
      .catch(() => { if (!cancelled) setFreeDesks([]) })
    return () => { cancelled = true }
  }, [branchId, category])

  const packages = category === 'permanent' ? permPackages : tempPackages
  const isCustomPlan = hoursPerDay === 'custom'

  // Keep hoursPerDay valid whenever category changes or live fee_config packages load in —
  // but leave an explicit "Custom" choice alone, it isn't tied to a package.
  useEffect(() => {
    if (!isCustomPlan && packages.length && !packages.some(p => p.hours === hoursPerDay)) {
      setHoursPerDay(packages[0].hours)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, packages])

  const [selectedStudent, setSelectedStudent] = useState(null)
  const [nameMatches, setNameMatches] = useState([])

  const lookupPhone = useCallback(async (p) => {
    if (p.length !== 10) return
    try {
      const { student } = await api('lookup_student', { phone: p })
      // Details a student just typed on the sign-up link are newer than what's on file —
      // don't overwrite them with a returning student's old name/course.
      const fromSignup = activeSignupRef.current?.phone === p
      if (student?.name) {
        if (!fromSignup) setName(student.name)
        setSelectedStudent(student)
      }
      if (student?.course && !fromSignup) setCourse(student.course)
      // A returning (inactive) student: fill the emergency contact on file, unless staff
      // already typed one or it came from the student's own sign-up.
      if (student && !student.is_member && student.emergency_contact && !fromSignup) {
        setEmergencyContact((current) => current || student.emergency_contact)
      }
    } catch { /* ignore */ }
  }, [])

  const signupsChanged = () => window.dispatchEvent(new Event('pss:signups-changed'))

  const releaseSignup = (s) => {
    if (s) api('release_signup_request', { id: s.id }).catch(() => {}).finally(signupsChanged)
  }

  // Leaving the page with a sign-up loaded puts it back for someone else (C2); if the tab is
  // just closed, the server releases the lock after 15 minutes anyway.
  useEffect(() => () => releaseSignup(activeSignupRef.current), [])

  const setSignup = (s) => { activeSignupRef.current = s; setActiveSignup(s) }

  const clearForm = () => {
    setName(''); setPhone(''); setEmergencyContact(''); setCourse(''); setReferralSource('')
    setSelectedStudent(null); setError('')
    setIdFront(null); setIdBack(null); setIdViewError('')
  }

  // The approving staff member may see the sign-up's Aadhaar photos (logged on the server).
  const viewSignupId = async () => {
    const s = activeSignupRef.current
    if (!s) return
    setIdViewBusy(true)
    setIdViewError('')
    try {
      setIdViewer(await api('get_signup_id_proof', { id: s.id }))
    } catch (e) {
      setIdViewError(e.message)
    } finally {
      setIdViewBusy(false)
    }
  }

  const approveSignup = async (r) => {
    setSignupError('')
    setSignupBusyId(r.id)
    try {
      const { request } = await api('claim_signup_request', { id: r.id })
      if (activeSignupRef.current && activeSignupRef.current.id !== request.id) releaseSignup(activeSignupRef.current)
      setSignup({ id: request.id, ref: request.ref, phone: request.phone, hasIdProof: !!request.hasIdProof })
      setSelectedStudent(null)
      setIdFront(null); setIdBack(null); setIdViewError('')
      setName(request.name)
      setPhone(request.phone)
      setEmergencyContact(request.emergencyContact)
      setCourse(request.course ?? '')
      setReferralSource(request.referralSource)
      setError('')
      formTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    } catch (e) {
      setSignupError(e.message)
    } finally {
      setSignupBusyId(null)
      signupsChanged()
    }
  }

  const putBackSignup = () => {
    releaseSignup(activeSignupRef.current)
    setSignup(null)
    clearForm()
  }

  const denySignup = (r) => { setSignupError(''); setDenyTarget(r) }

  const confirmDeny = async () => {
    const r = denyTarget
    if (!r) return
    setSignupBusyId(r.id)
    try {
      await api('deny_signup_request', { id: r.id })
      if (activeSignupRef.current?.id === r.id) { setSignup(null); clearForm() }
    } catch (e) {
      setSignupError(e.message)
    } finally {
      setDenyTarget(null)
      setSignupBusyId(null)
      signupsChanged()
    }
  }

  useEffect(() => {
    if (phone.length === 10) lookupPhone(phone)
  }, [phone, lookupPhone])

  useEffect(() => {
    if (selectedStudent && name === selectedStudent.name) return
    setSelectedStudent(null)
    if (!branchId || name.trim().length < 2) { setNameMatches([]); return }
    const id = setTimeout(() => {
      api('search_students_by_name', { branchId, query: name.trim() })
        .then(data => setNameMatches(data.students ?? []))
        .catch(() => setNameMatches([]))
    }, 250)
    return () => clearTimeout(id)
  }, [name, branchId, selectedStudent])

  const pickStudent = (s) => {
    setSelectedStudent(s)
    setName(s.name)
    setPhone(s.phone ?? '')
    setNameMatches([])
    // The name-search result is a thin row — re-look it up by phone so the
    // active-membership / returning-student status below is populated for this
    // path too, not just when staff type the phone number directly.
    if (s.phone) lookupPhone(s.phone)
  }

  useEffect(() => {
    if (withLocker && lockerStatus?.availableNumbers?.length && !lockerNo) {
      setLockerNo(lockerStatus.availableNumbers[0])
    }
  }, [withLocker, lockerStatus, lockerNo])

  // Mirrors create_membership's server-side duplicate guard so staff see the block up-front
  // instead of filling the whole form and being rejected at submit. The backend check is the
  // authoritative one — this is purely the friendlier surface for it.
  const blockedByActiveMembership = !!selectedStudent?.is_member

  // Aadhaar photos come from the student's sign-up, or are already on file for a returning
  // student; otherwise staff must take them here (create_membership refuses without them).
  const signupBringsId = !!activeSignup?.hasIdProof
  const studentHasId = !!selectedStudent?.has_id_proof
  const needsIdPhotos = !signupBringsId && !studentHasId
  const idPhotosRequired = needsIdPhotos && idSetting.required

  const monthlyFee = isCustomPlan ? (Number(customAmount) || 0) : (packages.find(p => p.hours === hoursPerDay)?.fee ?? 0)
  const isCustomDays = monthsPaid === 'custom'
  const discount = isCustomDays ? 0 : getMultiMonthDiscount(monthsPaid)
  const gross = isCustomDays ? (Number(customDaysAmount) || 0) : monthlyFee * monthsPaid
  const total = gross * (1 - discount / 100)
  const lockerExtra = withLocker ? 200 : 0
  const grandTotal = total + lockerExtra
  const advanceNum = Number(advanceAmount) || 0
  const amountPaid = paymentType === 'full' ? grandTotal : paymentType === 'partial' ? advanceNum : 0
  const amountRemaining = Math.max(grandTotal - amountPaid, 0)

  // Auto-prorate the custom-day amount from the selected plan's monthly rate whenever the
  // day count changes — staff can still freely edit the amount afterward if the negotiated
  // price differs from the straight proration.
  useEffect(() => {
    if (!isCustomDays) return
    const days = Number(customDays) || 0
    if (days > 0 && monthlyFee > 0) {
      setCustomDaysAmount(String(Math.round((monthlyFee / 30) * days)))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customDays, monthlyFee, isCustomDays])

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!/^\d{10}$/.test(phone)) return setError('Phone must be 10 digits')
    if (blockedByActiveMembership) {
      return setError(`${selectedStudent.name} already has an active membership. Renew it from their profile, or close it before registering again.`)
    }
    if (name.trim().split(/\s+/).length < 2) return setError('Please enter the full name (first and last name)')
    if (!/^\d{10}$/.test(emergencyContact)) return setError('Emergency contact must be a 10 digit phone number')
    if (phone === emergencyContact) return setError('Emergency contact cannot be the same as the primary phone number')
    if (!referralSource) return setError('Please select how the student heard about us')
    if (category === 'permanent' && !deskId) return setError('Select a cabin for this permanent membership')
    if (paymentType === 'partial' && (advanceNum <= 0 || advanceNum >= grandTotal)) {
      return setError('A partial payment must be more than ₹0 and less than the total. Otherwise use Full Paid or Full Pending.')
    }
    if (isCustomPlan && !(Number(customAmount) > 0)) return setError('Enter a valid custom amount')
    if (isCustomPlan && !(Number(customWeekdayHours) > 0)) return setError('Enter valid weekday hours')
    if (isCustomDays && !(Number(customDays) > 0)) return setError('Enter a valid number of days')
    if (isCustomDays && !(Number(customDaysAmount) > 0)) return setError('Enter a valid amount collected')
    if (amountPaid > 0 && !isSplitValid(paymentMode, amountPaid)) return setError('Cash + UPI must add up to the amount paid now')
    if (idPhotosRequired && (!idFront || !idBack)) return setError("Add photos of the front and back of the student's Aadhaar card")
    if (needsIdPhotos && !idFront !== !idBack) return setError('Add photos of both the front and back of the Aadhaar card, or neither')
    setLoading(true)
    setError('')
    try {
      const result = await api('create_membership', {
        branchId, name, phone, category,
        deskId: category === 'permanent' ? deskId : undefined,
        hoursPerDay: isCustomPlan ? Number(customWeekdayHours) : hoursPerDay,
        monthsPaid: isCustomDays ? undefined : monthsPaid, paymentMode: paymentMode.mode,
        cashAmount: paymentMode.cashAmount, upiAmount: paymentMode.upiAmount, course,
        emergencyContact, referralSource,
        withLocker, lockerNo: withLocker ? lockerNo : null,
        advanceAmount: paymentType === 'full' ? null : paymentType === 'partial' ? advanceNum : 0,
        startDate: startDate || undefined,
        isCustomPlan: isCustomPlan || undefined,
        customAmount: isCustomPlan ? Number(customAmount) : undefined,
        weekendHours: isCustomPlan ? (Number(customWeekendHours) || Number(customWeekdayHours)) : undefined,
        isCustomDays: isCustomDays || undefined,
        customDays: isCustomDays ? Number(customDays) : undefined,
        customDaysAmount: isCustomDays ? Number(customDaysAmount) : undefined,
        signupId: activeSignup?.id,
        idFront: needsIdPhotos ? idFront || undefined : undefined,
        idBack: needsIdPhotos ? idBack || undefined : undefined,
      })
      if (activeSignup) { setSignup(null); signupsChanged() }
      setIdFront(null); setIdBack(null)
      // The backend skips the locker (and its ₹200) if the number was taken moments before
      // submit — the receipt must not show money that was never charged.
      const receiptTotal = withLocker && result.lockerWarning ? grandTotal - lockerExtra : grandTotal
      // (Any part of a partial advance that was meant for that locker is handed back — the
      // warning says how much — so it can't count as paid toward the smaller total either.)
      const receiptPaid = paymentType === 'full' ? receiptTotal : Math.min(amountPaid, receiptTotal)
      setReceipt({ ...result, name, phone, total: receiptTotal, amountPaid: receiptPaid, amountRemaining: Math.max(receiptTotal - receiptPaid, 0) })
      openWhatsApp(phone, (waTemplate || DEFAULT_WELCOME_TEMPLATE).replace(/\{name\}/gi, name))
      setWaSent(true)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  if (receipt) {
    return (
      <div className="card" style={{ maxWidth: 480 }}>
        <h1 style={{ color: 'var(--accent)' }}>Membership Created</h1>
        <p style={{ color: '#4ade80', fontWeight: 600, margin: '0.35rem 0 0.75rem' }}>✓ Membership successfully created</p>
        <p><strong>{receipt.name}</strong></p>
        {receipt.cabinNo && <p>Cabin: {receipt.cabinNo}</p>}
        {receipt.lockerWarning && <p className="error-msg">⚠ {receipt.lockerWarning}</p>}
        <p className="mono">Total: {formatCurrency(receipt.total)}</p>
        {receipt.amountRemaining > 0 && (
          <>
            <p className="mono" style={{ color: '#4ade80' }}>Paid: {formatCurrency(receipt.amountPaid)}</p>
            <p className="mono" style={{ color: 'var(--accent)', fontWeight: 700, fontSize: '1.05rem' }}>
              Remaining to be paid: {formatCurrency(receipt.amountRemaining)}
            </p>
          </>
        )}

        {receipt.phone && (
          <div style={{ marginTop: '1.1rem', paddingTop: '1rem', borderTop: '1px solid var(--border)' }}>
            <p style={{ color: waSent ? '#4ade80' : 'var(--text-muted)', fontSize: '0.82rem', marginBottom: '0.6rem' }}>
              {waSent ? `WhatsApp welcome message sent to ${receipt.phone}` : `A welcome message will be sent to ${receipt.phone}.`}
            </p>
            <button
              type="button"
              onClick={() => openWhatsApp(receipt.phone, (waTemplate || DEFAULT_WELCOME_TEMPLATE).replace(/\{name\}/gi, receipt.name))}
              style={{
                width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem',
                padding: '0.65rem', borderRadius: 999, fontWeight: 700, cursor: 'pointer',
                background: 'rgba(74,222,128,0.1)', border: '1px solid rgba(74,222,128,0.4)', color: '#4ade80',
              }}
            >
              Resend WhatsApp Message
            </button>
          </div>
        )}

        <div style={{ display: 'flex', gap: '0.75rem', marginTop: '1rem' }}>
          <button type="button" className="btn btn-primary" onClick={() => { setReceipt(null); setWaSent(false) }}>New Membership</button>
          <button type="button" className="btn btn-ghost" onClick={() => navigate('/students')}>View Students</button>
        </div>
      </div>
    )
  }

  return (
    <>
    {denyTarget && (
      <ConfirmDialog
        title={`Deny sign-up #${denyTarget.ref}?`} testId="deny-signup-dialog" danger
        confirmLabel="Deny & delete" busy={signupBusyId === denyTarget.id}
        onConfirm={confirmDeny} onCancel={() => setDenyTarget(null)}
      >
        <strong style={{ color: 'var(--text)' }}>{denyTarget.name}</strong>'s details will be deleted. They can fill in the sign-up link again if needed.
      </ConfirmDialog>
    )}
    {idViewer && activeSignup && (
      <IdProofViewer
        title={`Aadhaar card: sign-up #${activeSignup.ref}`} front={idViewer.front} back={idViewer.back}
        footer={<p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.6rem' }}>You can see these because you are registering this sign-up. After registration only the owner and admin can see them. This view is recorded.</p>}
        onClose={() => setIdViewer(null)}
      />
    )}
    {/* Form on the left; Pending sign-ups on the right (with the owner's WhatsApp message under
        it). On narrow screens Pending sign-ups comes first — see .registration-layout. */}
    <div className="registration-layout">
    {signups && (
      <div className="registration-signups">
        <PendingSignupsPanel
          requests={signups.requests} branchId={branchId} activeSignupId={activeSignup?.id}
          busyId={signupBusyId} error={signupError || signups.error}
          onApprove={approveSignup} onDeny={denySignup}
        />
      </div>
    )}
    <div className="card registration-form" ref={formTopRef}>
      {activeSignup && (
        <div data-testid="signup-prefill-banner" style={{ background: 'rgba(244,114,182,0.08)', border: '1px solid rgba(244,114,182,0.4)', borderRadius: 6, padding: '0.55rem 0.7rem', marginBottom: '1rem', fontSize: '0.82rem' }}>
          <strong style={{ color: '#f472b6' }}>From self sign-up #{activeSignup.ref}</strong>. Check the details with the student, choose the plan and payment, then press Create Membership.
          <button type="button" className="btn btn-ghost" style={{ marginLeft: '0.5rem', fontSize: '0.75rem', padding: '0.2rem 0.6rem' }} onClick={putBackSignup}>Put back</button>
        </div>
      )}
      <form onSubmit={handleSubmit}>
        <div className="form-group" style={{ position: 'relative' }}>
          <label>Full Name *</label>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Enter your Full Name" autoComplete="off" required />
          {selectedStudent && !selectedStudent.is_member && !selectedStudent.is_returning && (
            <p style={{ fontSize: '0.75rem', color: '#4ade80', marginTop: '0.3rem' }}>✓ Matched existing student</p>
          )}
          {nameMatches.length > 0 && (
            <div style={{
              position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 20,
              background: '#141414', border: '1px solid #333', borderRadius: 4, marginTop: 2,
              maxHeight: 180, overflowY: 'auto',
            }}>
              {nameMatches.map(s => (
                <button
                  key={s.id} type="button" onClick={() => pickStudent(s)}
                  style={{
                    display: 'flex', justifyContent: 'space-between', width: '100%', padding: '0.5rem 0.75rem',
                    background: 'none', border: 'none', color: 'var(--text)', cursor: 'pointer', fontSize: '0.85rem', textAlign: 'left',
                  }}
                >
                  <span>{s.name}</span>
                  <span className="mono" style={{ color: 'var(--text-muted)' }}>{s.phone}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="form-group">
          <label>Phone Number *</label>
          <input value={phone} onChange={(e) => { setPhone(e.target.value.replace(/\D/g, '').slice(0, 10)); setSelectedStudent(null) }} required />
          {blockedByActiveMembership && (
            <div style={{
              marginTop: '0.5rem', padding: '0.6rem 0.7rem', borderRadius: 6,
              background: 'rgba(255,60,60,0.08)', border: '1px solid rgba(255,60,60,0.4)',
            }}>
              <p style={{ fontSize: '0.8rem', color: '#ff8888', fontWeight: 700, marginBottom: '0.25rem' }}>
                This phone already has an active membership
              </p>
              <p style={{ fontSize: '0.76rem', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                {selectedStudent.name} holds an active <span className="cap">{selectedStudent.active_membership?.category}</span> membership
                {selectedStudent.active_branch_name ? ` at ${selectedStudent.active_branch_name}` : ''}
                {selectedStudent.active_membership?.end_date ? `, valid until ${formatDate(selectedStudent.active_membership.end_date)}` : ''}.
                Registering again would create a duplicate. Use <strong>Renew</strong> on their profile, or close the membership first.
              </p>
              <button
                type="button" className="btn btn-ghost"
                style={{ marginTop: '0.5rem', fontSize: '0.78rem', padding: '0.3rem 0.7rem' }}
                onClick={() => navigate(`/students/${selectedStudent.id}`)}
              >
                Open their profile →
              </button>
            </div>
          )}
          {selectedStudent?.is_returning && (
            <div style={{
              marginTop: '0.5rem', padding: '0.6rem 0.7rem', borderRadius: 6,
              background: 'rgba(74,222,128,0.07)', border: '1px solid rgba(74,222,128,0.35)',
            }}>
              <p style={{ fontSize: '0.8rem', color: '#4ade80', fontWeight: 700, marginBottom: '0.25rem' }}>
                ↩ Returning student
              </p>
              <p style={{ fontSize: '0.76rem', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                {selectedStudent.name} was previously a <span className="cap">{selectedStudent.last_membership_category}</span> member
                {selectedStudent.last_membership_end ? ` until ${formatDate(selectedStudent.last_membership_end)}` : ''}.
                Their past attendance and payment history stays on record, and their Total Visits / Hours Studied
                counters restart from zero for this new membership.
              </p>
            </div>
          )}
        </div>
        <div className="form-group">
          <label>Emergency Contact (10-digit phone) *</label>
          <input
            value={emergencyContact}
            onChange={(e) => setEmergencyContact(e.target.value.replace(/\D/g, '').slice(0, 10))}
            placeholder="Contact in case of emergency"
            required
          />
        </div>
        <div className="form-group">
          <label>How did you hear about us? *</label>
          <select value={referralSource} onChange={(e) => setReferralSource(e.target.value)} required>
            <option value="">Select an option</option>
            {REFERRAL_OPTIONS.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
          </select>
        </div>
        <div className="form-group">
          <label>Course (NEET PG, UPSC, CA, etc.)</label>
          <input value={course} onChange={(e) => setCourse(e.target.value)} placeholder="What are they preparing for?" />
        </div>
        <div className="form-group" data-testid="registration-id-proof">
          <label>Aadhaar card photos{needsIdPhotos && !idPhotosRequired ? ' (optional)' : ' *'}</label>
          {signupBringsId ? (
            <div style={{ background: 'rgba(74,222,128,0.07)', border: '1px solid rgba(74,222,128,0.35)', borderRadius: 6, padding: '0.55rem 0.7rem' }}>
              <p style={{ fontSize: '0.8rem', color: '#4ade80', fontWeight: 600 }}>Sent by the student with sign-up #{activeSignup.ref}</p>
              <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '0.25rem 0 0.45rem' }}>
                Check that the photos match the student before you create the membership.
                {studentHasId && ' This student already has photos on file: those are kept, and only the owner or admin can replace them from the profile.'}
              </p>
              <button type="button" className="btn btn-ghost" style={{ fontSize: '0.78rem', padding: '0.3rem 0.7rem' }} onClick={viewSignupId} disabled={idViewBusy}>
                {idViewBusy ? 'Opening…' : 'View Aadhaar photos'}
              </button>
              {idViewError && <p className="error-msg">{idViewError}</p>}
            </div>
          ) : studentHasId ? (
            <p style={{ fontSize: '0.8rem', color: '#4ade80' }}>
              Already on file for this student. The owner or admin can replace them from the student's profile.
            </p>
          ) : (
            <>
              <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                <IdPhotoPicker label="Front" value={idFront} onChange={setIdFront} disabled={loading} testId="registration-id-front" />
                <IdPhotoPicker label="Back" value={idBack} onChange={setIdBack} disabled={loading} testId="registration-id-back" />
              </div>
              <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.4rem' }}>
                Take clear photos of the student's Aadhaar card. After registration, only the owner and admin can see them.
                {!idPhotosRequired && " Not required right now: they can also be added later from the student's profile."}
              </p>
            </>
          )}
        </div>
        <div className="form-group">
          <label>Category</label>
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="temporary">Temporary (floating seat)</option>
            <option value="permanent">Permanent (fixed cabin)</option>
          </select>
        </div>
        {category === 'permanent' && (
          <div className="form-group">
            <label>Cabin *</label>
            <select value={deskId} onChange={(e) => setDeskId(e.target.value)} required>
              <option value="">Select a cabin</option>
              {freeDesks.map(d => <option key={d.id} value={d.id}>{d.label}</option>)}
            </select>
            <p style={{ marginTop: '0.4rem', fontSize: '0.78rem', color: freeDesks.length ? 'var(--text-muted)' : '#ff8888' }}>
              {freeDesks.length
                ? `${freeDesks.length} cabin${freeDesks.length === 1 ? '' : 's'} free at this branch`
                : 'No free cabins at this branch. Add them to the Waitlist tab instead.'}
            </p>
          </div>
        )}
        <div className="form-group">
          <label>Hours per Day</label>
          <select value={hoursPerDay} onChange={(e) => setHoursPerDay(e.target.value === 'custom' ? 'custom' : Number(e.target.value))}>
            {packages.map(p => (
              <option key={p.hours} value={p.hours}>{p.hours} hrs/day · {formatCurrency(p.fee)}/mo</option>
            ))}
            <option value="custom">Custom Plan</option>
          </select>
        </div>
        {isCustomPlan && (
          <div className="form-group">
            <label>Custom Plan Details</label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <input
                type="number" min={0} placeholder="Amount Collected (₹/mo)"
                value={customAmount} onChange={(e) => setCustomAmount(e.target.value)}
              />
              <input
                type="number" min={0} step={0.5} placeholder="Weekday Hours"
                value={customWeekdayHours} onChange={(e) => setCustomWeekdayHours(e.target.value)}
              />
              <input
                type="number" min={0} step={0.5} placeholder="Weekend Hours (defaults to weekday if left blank)"
                value={customWeekendHours} onChange={(e) => setCustomWeekendHours(e.target.value)}
              />
            </div>
          </div>
        )}
        <div className="form-group">
          <label>Months Paid Upfront</label>
          <select value={monthsPaid} onChange={(e) => setMonthsPaid(e.target.value === 'custom' ? 'custom' : Number(e.target.value))}>
            {[1, 2, 3, 6].map(m => (
              <option key={m} value={m}>{m} month{m > 1 ? 's' : ''}{getMultiMonthDiscount(m) ? ` (${getMultiMonthDiscount(m)}% off)` : ''}</option>
            ))}
            <option value="custom">Custom (enter number of days)</option>
          </select>
        </div>
        {isCustomDays && (
          <div className="form-group">
            <label>Custom Duration</label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <input
                type="number" min={1} placeholder="Number of Days"
                value={customDays} onChange={(e) => setCustomDays(e.target.value)}
              />
              <input
                type="number" min={0} placeholder="Amount collected (₹), filled in automatically"
                value={customDaysAmount} onChange={(e) => setCustomDaysAmount(e.target.value)}
              />
            </div>
          </div>
        )}
        <div className="form-group">
          <label>Start Date</label>
          <input type="date" value={startDate} max={shiftDate(todayISO(), 60)} onChange={(e) => setStartDate(e.target.value)} />
          {startDate > todayISO() && (
            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
              Starts on {formatDate(startDate)}. The payment counts today; check-in opens on the start date.
            </div>
          )}
        </div>
        <div className="form-group">
          <label>Locker</label>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button
              type="button" onClick={() => setWithLocker(false)}
              style={{
                flex: 1, padding: '0.6rem', border: `1px solid ${!withLocker ? 'var(--accent)' : '#333'}`,
                borderRadius: 999, background: !withLocker ? 'rgba(255,215,0,0.08)' : '#141414',
                color: !withLocker ? 'var(--accent)' : 'var(--text-muted)', cursor: 'pointer', fontWeight: 600, fontSize: '0.88rem',
              }}
            >Avail Later</button>
            <button
              type="button" onClick={() => setWithLocker(true)}
              disabled={lockerStatus != null && lockerStatus.available <= 0}
              style={{
                flex: 1, padding: '0.6rem', border: `1px solid ${withLocker ? 'var(--accent)' : '#333'}`,
                borderRadius: 999, background: withLocker ? 'rgba(255,215,0,0.08)' : '#141414',
                color: withLocker ? 'var(--accent)' : 'var(--text-muted)', cursor: 'pointer', fontWeight: 600, fontSize: '0.88rem',
                opacity: (lockerStatus != null && lockerStatus.available <= 0) ? 0.4 : 1,
              }}
            >Avail Now</button>
          </div>

          {lockerStatus && (
            <p style={{ marginTop: '0.5rem', fontSize: '0.78rem', color: lockerStatus.available > 0 ? 'var(--text-muted)' : '#ff8888' }}>
              {lockerStatus.available > 0 ? `${lockerStatus.available} of ${lockerStatus.capacity} lockers available at this branch` : 'No lockers available at this branch right now'}
            </p>
          )}

          {withLocker ? (
            <div style={{ marginTop: '0.6rem', padding: '0.75rem', background: 'rgba(255,215,0,0.05)', border: '1px solid rgba(255,215,0,0.25)', borderRadius: 6 }}>
              <label style={{ fontSize: '0.8rem' }}>Locker Number</label>
              <select value={lockerNo} onChange={(e) => setLockerNo(e.target.value)}>
                {(lockerStatus?.availableNumbers ?? []).map(n => <option key={n} value={n}>Locker {n}</option>)}
              </select>
              <p style={{ marginTop: '0.4rem', fontSize: '0.75rem', color: 'var(--text-muted)' }}>₹100/mo + ₹100 refundable deposit</p>
            </div>
          ) : (
            <p style={{ marginTop: '0.4rem', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              No locker charge now. A locker can be added later from the student's profile.
            </p>
          )}
        </div>
        <div className="form-group">
          <label>Payment Mode</label>
          <PaymentModeSelector value={paymentMode} onChange={setPaymentMode} total={amountPaid} />
        </div>
        <div className="form-group">
          <label>Payment Status</label>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            {[
              { value: 'full', label: '✓ Full Paid' },
              { value: 'partial', label: '½ Partial Pending' },
              { value: 'pending', label: '✕ Full Pending' },
            ].map(({ value, label }) => (
              <button key={value} type="button" onClick={() => setPaymentType(value)}
                style={{ flex: 1, padding: '0.6rem', border: `1px solid ${paymentType === value ? 'var(--accent)' : '#333'}`, borderRadius: 999, background: paymentType === value ? 'rgba(255,215,0,0.08)' : '#141414', color: paymentType === value ? 'var(--accent)' : 'var(--text-muted)', cursor: 'pointer', fontWeight: 600, fontSize: '0.85rem' }}
              >{label}</button>
            ))}
          </div>
        </div>
        {paymentType === 'partial' && (
          <div className="form-group">
            <label>Advance Amount (₹)</label>
            <input
              type="number"
              value={advanceAmount}
              onChange={(e) => setAdvanceAmount(e.target.value)}
              placeholder="Amount paid now"
              min={0}
              max={grandTotal}
            />
          </div>
        )}
        <div className="card" style={{ marginBottom: '1rem', background: 'rgba(255,215,0,0.05)' }}>
          <p className="mono">
            {isCustomDays
              ? `${customDays || 0} day${Number(customDays) === 1 ? '' : 's'} = ${formatCurrency(gross)}`
              : `Monthly: ${formatCurrency(monthlyFee)} × ${monthsPaid} = ${formatCurrency(gross)}`}
          </p>
          {discount > 0 && <p className="mono" style={{ color: '#4ade80' }}>Discount: {discount}% (−{formatCurrency(gross - total)})</p>}
          {withLocker && <p className="mono">Locker: +{formatCurrency(lockerExtra)}</p>}
          <p className="mono" style={{ color: 'var(--accent)', fontSize: '1.1rem', marginTop: '0.5rem' }}>
            Total: {formatCurrency(grandTotal)}
          </p>
          {paymentType === 'pending' && (
            <p className="mono" style={{ color: 'var(--accent)', fontWeight: 700 }}>
              Remaining to be paid: {formatCurrency(amountRemaining)}
            </p>
          )}
          {paymentType === 'partial' && (
            <>
              <p className="mono" style={{ color: '#4ade80' }}>Paid now: {formatCurrency(amountPaid)}</p>
              <p className="mono" style={{ color: 'var(--accent)', fontWeight: 700 }}>
                Remaining to be paid: {formatCurrency(amountRemaining)}
              </p>
            </>
          )}
        </div>
        {error && <p className="error-msg">{error}</p>}
        <button type="submit" className="btn btn-primary" disabled={loading || !branchId || blockedByActiveMembership}>
          {loading ? 'Creating…' : 'Create Membership'}
        </button>
      </form>
    </div>

    {isOwner && (
      <div className="registration-extra" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div className="card">
        <h3 style={{ color: 'var(--accent)', marginBottom: '0.5rem' }}>WhatsApp Welcome Message</h3>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginBottom: '0.75rem' }}>
          Sent automatically to the phone number above as soon as the membership is created. Use <code>{'{name}'}</code> where
          the student's name should go; it is filled in for each new membership. Shared by all staff and devices:
          saving here changes what everyone sends.
        </p>
        <div className="form-group" style={{ marginBottom: '0.5rem' }}>
          <textarea rows={6} value={waTemplateDraft} onChange={(e) => setWaTemplateDraft(e.target.value)} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <button
            type="button" className="btn btn-primary"
            disabled={waTemplateSaving || waTemplateDraft === waTemplate}
            onClick={saveWaTemplate}
          >{waTemplateSaving ? 'Saving…' : 'Save for All Staff'}</button>
          {waTemplateMsg && <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{waTemplateMsg}</span>}
        </div>
      </div>
      {isAdmin && (
        <div className="card" data-testid="id-proof-setting">
          <h3 style={{ color: 'var(--accent)', marginBottom: '0.5rem' }}>Aadhaar Photos at the Desk</h3>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginBottom: '0.75rem' }}>
            On: staff must add the Aadhaar photos to complete a New Registration. Off: staff can register without them.
            Students signing up through the join link must always add them. One setting for all branches; only the admin sees it.
          </p>
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', cursor: idSettingSaving ? 'wait' : 'pointer' }}>
            <input
              type="checkbox" checked={idSetting.required} disabled={idSettingSaving}
              onChange={(e) => saveIdSetting(e.target.checked)} data-testid="id-proof-setting-toggle"
            />
            <span>Require Aadhaar photos at desk registrations</span>
          </label>
          <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.5rem' }}>
            {idSettingMsg || (idSetting.updatedAt
              ? `Now ${idSetting.required ? 'on' : 'off'}. Last changed by ${idSetting.updatedBy || 'someone'} on ${new Date(idSetting.updatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}.`
              : 'Now on (the default).')}
          </p>
        </div>
      )}
      </div>
    )}
    </div>
    </>
  )
}

// ── Waitlist tab ────────────────────────────────────────────────────────────
function WaitlistTab({ branchId }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [hoursPerDay, setHoursPerDay] = useState('')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [removeTarget, setRemoveTarget] = useState(null)

  const load = useCallback(() => {
    if (!branchId) return
    setLoading(true)
    api('get_permanent_waitlist', { branchId }).then(setData).catch(() => setData(null)).finally(() => setLoading(false))
  }, [branchId])

  useEffect(() => { load() }, [load])

  const handleAdd = async (e) => {
    e.preventDefault()
    if (!/^\d{10}$/.test(phone)) return setError('Phone must be 10 digits')
    if (!name.trim()) return setError('Name is required')
    setSaving(true)
    setError('')
    try {
      await api('join_permanent_waitlist', { branchId, name: name.trim(), phone, hoursPerDay: hoursPerDay ? Number(hoursPerDay) : null, notes })
      setName(''); setPhone(''); setHoursPerDay(''); setNotes('')
      load()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const confirmRemove = async () => {
    if (!removeTarget) return
    await api('remove_from_waitlist', { waitlistId: removeTarget.id, status: 'cancelled' })
    setRemoveTarget(null)
    load()
  }

  if (loading) return <p>Loading…</p>
  if (!data) return <p>Could not load waitlist.</p>

  if (!data.isFull && !DEV_MODE) {
    return (
      <div className="card">
        <h3 style={{ color: 'var(--accent)', marginBottom: '0.5rem' }}>Waitlist</h3>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.88rem' }}>
          The waitlist activates only once every permanent seat at this branch is occupied.
          There {data.freeDesks === 1 ? 'is' : 'are'} currently <strong style={{ color: 'var(--accent)' }}>{data.freeDesks}</strong> free desk{data.freeDesks === 1 ? '' : 's'}. Register new permanent members directly from the "New Registration" tab.
        </p>
      </div>
    )
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 380px) 1fr', gap: '1rem', alignItems: 'start' }}>
      <div className="card">
        <h3 style={{ color: 'var(--accent)', marginBottom: '0.5rem' }}>Add to Waitlist</h3>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem', marginBottom: '1rem' }}>
          All permanent seats are taken. New sign-ups wait here, first come first served.
        </p>
        <form onSubmit={handleAdd}>
          <div className="form-group">
            <label>Full Name *</label>
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </div>
          <div className="form-group">
            <label>Phone Number *</label>
            <input value={phone} onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 10))} required />
          </div>
          <div className="form-group">
            <label>Hours per Day (preference)</label>
            <input type="number" min={1} max={24} value={hoursPerDay} onChange={(e) => setHoursPerDay(e.target.value)} />
          </div>
          <div className="form-group">
            <label>Notes</label>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} placeholder="Optional" />
          </div>
          {error && <p className="error-msg">{error}</p>}
          <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Adding…' : 'Add to Waitlist'}</button>
        </form>
      </div>

      <div className="card">
        <h3 style={{ color: 'var(--accent)', marginBottom: '0.75rem' }}>Waiting ({data.waitlist.length})</h3>
        {data.waitlist.length === 0 ? (
          <p style={{ color: 'var(--text-muted)' }}>No one on the waitlist yet.</p>
        ) : (
          <table className="data-table">
            <thead>
              <tr><th>Position</th><th>Name</th><th>Phone</th><th>Hours/Day</th><th>Waiting Since</th><th>Notes</th><th></th></tr>
            </thead>
            <tbody>
              {data.waitlist.map((w, i) => (
                <tr key={w.id}>
                  <td className="mono" style={{ fontWeight: 700, color: i === 0 ? 'var(--accent)' : undefined }}>#{i + 1}</td>
                  <td>{w.name}</td>
                  <td className="mono">{w.phone}</td>
                  <td className="mono">{w.hours_per_day ?? '—'}</td>
                  <td className="mono">{formatDate(w.created_at)}</td>
                  <td style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>{w.notes || '—'}</td>
                  <td>
                    <button type="button" className="btn btn-ghost" style={{ padding: '0.3rem 0.6rem', fontSize: '0.78rem' }} onClick={() => setRemoveTarget(w)}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {removeTarget && (
        <div className="modal-overlay" onClick={() => setRemoveTarget(null)}>
          <div className="modal" style={{ maxWidth: 380 }} onClick={(e) => e.stopPropagation()}>
            <h2>Remove from Waitlist</h2>
            <div className="card" style={{ margin: '1rem 0', background: 'rgba(255,60,60,0.06)' }}>
              <p style={{ fontSize: '0.9rem' }}>Remove <strong>{removeTarget.name}</strong> from the permanent seat waitlist?</p>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setRemoveTarget(null)}>Cancel</button>
              <button type="button" className="btn btn-primary" onClick={confirmRemove}>Remove</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Locker tab ──────────────────────────────────────────────────────────────
function LockerTab({ branchId }) {
  const navigate = useNavigate()
  const [lockers, setLockers] = useState([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!branchId) return
    setLoading(true)
    try {
      const data = await api('list_lockers', { branchId })
      setLockers(data.lockers ?? [])
    } catch (e) { console.error(e) }
    finally { setLoading(false) }
  }, [branchId])

  useEffect(() => { load() }, [load])

  const sorted = [...lockers].sort((a, b) =>
    (Number(a.locker_no) - Number(b.locker_no)) || a.locker_no.localeCompare(b.locker_no))

  return (
    <div className="card">
      <h2 style={{ color: 'var(--accent)', marginBottom: '1rem' }}>Lockers ({sorted.length})</h2>
      {loading ? (
        <p style={{ color: 'var(--text-muted)' }}>Loading…</p>
      ) : sorted.length === 0 ? (
        <p style={{ color: 'var(--text-muted)' }}>No lockers currently assigned at this branch.</p>
      ) : (
        <table className="data-table">
          <thead>
            <tr><th>Locker No</th><th>Student</th><th>Phone</th><th>Start Date</th><th>Due Date</th><th>Status</th></tr>
          </thead>
          <tbody>
            {sorted.map(l => (
              <tr
                key={l.id}
                style={{ cursor: l.student_id ? 'pointer' : 'default' }}
                onClick={() => l.student_id && navigate(`/students/${l.student_id}`)}
              >
                <td className="mono">{l.locker_no}</td>
                <td>{l.students?.name ?? '—'}</td>
                <td className="mono">{l.students?.phone ?? '—'}</td>
                <td className="mono">{formatDate(l.created_at)}</td>
                <td className="mono">{formatDate(l.locker_due_date)}</td>
                <td>
                  <span className={`badge ${Number(l.fee_due) > 0 ? 'badge-pending' : 'badge-active'}`}>
                    {Number(l.fee_due) > 0 ? `Pending ${formatCurrency(l.fee_due)}` : 'Paid'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

function groupByBranchName(rows) {
  const groups = new Map()
  for (const row of rows) {
    const key = row.branches?.name ?? row.branch_name ?? 'Unknown Branch'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
}

// ── Combined Hall — read-only, every branch's active members at once. New
// Registration/Locker/Waitlist all belong to one specific branch, so they're only offered
// once a real branch is selected — switch out of Combined Hall from the branch dropdown to
// use them, or drill into a student's profile below for renew/hold/quit actions.
function CombinedMembershipView() {
  const [members, setMembers] = useState(null)
  const [error, setError] = useState('')
  const [branchFilter, setBranchFilter] = useState(null) // null = every branch

  const load = useCallback(async () => {
    setError('')
    try {
      const data = await api('list_active_memberships', { allBranches: true })
      setMembers(data.members ?? [])
    } catch (err) {
      setError(err.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const allGroups = members ? groupByBranchName(members) : []
  const visibleGroups = branchFilter ? allGroups.filter(([name]) => name === branchFilter) : allGroups

  return (
    <>
      <div className="page-header"><h1>Membership · Combined Hall</h1></div>
      {error && <p className="error-msg" style={{ marginBottom: '1rem' }}>{error}</p>}
      {members && allGroups.length > 0 && (
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
          <button type="button" className={`btn ${branchFilter === null ? 'btn-primary' : 'btn-ghost'}`} style={{ padding: '0.35rem 0.9rem', fontSize: '0.82rem' }} onClick={() => setBranchFilter(null)}>
            All Branches ({members.length})
          </button>
          {allGroups.map(([name, rows]) => (
            <button
              key={name} type="button"
              className={`btn ${branchFilter === name ? 'btn-primary' : 'btn-ghost'}`}
              style={{ padding: '0.35rem 0.9rem', fontSize: '0.82rem' }}
              onClick={() => setBranchFilter(name)}
            >
              {name} ({rows.length})
            </button>
          ))}
        </div>
      )}
      {!members ? <p>Loading…</p> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {visibleGroups.map(([branchName, rows]) => (
            <div key={branchName} className="card">
              <h3 style={{ color: 'var(--accent)', marginBottom: '0.75rem' }}>{branchName} · {rows.length} active membership{rows.length === 1 ? '' : 's'}</h3>
              <table className="data-table">
                <thead>
                  <tr><th>Student</th><th>Category</th><th>Hours</th><th>Cabin</th><th>Start</th><th>End</th><th>Fee Due</th></tr>
                </thead>
                <tbody>
                  {rows.map(m => (
                    <tr key={m.membership_id} className={m.fee_due > 0 ? 'row-overdue' : ''}>
                      <td>
                        <Link to={`/students/${m.student_id}`} style={{ color: 'var(--accent)' }}>{m.student_name}</Link>
                        <div className="mono" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{m.student_phone}</div>
                      </td>
                      <td className="cap">{m.category}</td>
                      <td className="mono">{m.hours_per_day}h/day</td>
                      <td>{m.cabin_no ?? '—'}</td>
                      <td className="mono">{formatDate(m.start_date)}</td>
                      <td className="mono">{formatDate(m.end_date)}</td>
                      <td className="mono" style={{ color: m.fee_due > 0 ? '#ff8888' : undefined, fontWeight: m.fee_due > 0 ? 700 : 400 }}>{formatCurrency(m.fee_due)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

// ── Page ───────────────────────────────────────────────────────────────────
export default function MembershipPage() {
  const { branchId, isCombinedHall } = useAuth()
  // SSP: pending self sign-ups, polled once by the Shell and shared through the Outlet.
  const { signups } = useOutletContext() ?? {}
  const pendingHere = (signups?.requests ?? []).filter(r => r.branchId === branchId).length
  const [tab, setTab] = useState('active')
  const [tempPackages, setTempPackages] = useState(DEFAULT_TEMP_PACKAGES)
  const [permPackages, setPermPackages] = useState(DEFAULT_PERM_PACKAGES)

  // Pull live membership fee rates so a change in Branch Settings shows up here immediately
  const loadFeeConfig = useCallback(async () => {
    try {
      const { config } = await api('list_fee_config')
      const membershipRows = (config ?? []).filter(f => f.config_type === 'membership')
      const toPackages = (category) => membershipRows
        .filter(f => f.cabin_type === category)
        .map(f => ({ hours: f.hours_per_day, fee: Number(f.fee) }))
        .sort((a, b) => a.hours - b.hours)
      const temp = toPackages('temporary')
      const perm = toPackages('permanent')
      if (temp.length) setTempPackages(temp)
      if (perm.length) setPermPackages(perm)
    } catch { /* fall back to defaults */ }
  }, [])

  useEffect(() => { loadFeeConfig() }, [loadFeeConfig])

  if (isCombinedHall) return <CombinedMembershipView />

  return (
    <>
      <div className="page-header"><h1>Membership</h1></div>
      <div className="tabs">
        <button type="button" className={tab === 'active' ? 'active' : ''} onClick={() => setTab('active')}>Active Members</button>
        <button type="button" className={tab === 'new' ? 'active' : ''} onClick={() => setTab('new')}>
          New Registration{pendingHere > 0 && <span data-testid="signup-tab-badge" style={{ marginLeft: '0.35rem', background: '#f472b6', color: '#1f0a17', borderRadius: 999, padding: '0 0.4rem', fontSize: '0.7rem', fontWeight: 700 }}>{pendingHere}</span>}
        </button>
        <button type="button" className={tab === 'locker' ? 'active' : ''} onClick={() => setTab('locker')}>Locker</button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => setTab('waitlist')}
          style={{
            marginLeft: 'auto', padding: '0.6rem 1.4rem', fontSize: '1rem',
            background: 'var(--accent)', color: 'var(--bg)', border: 'none',
          }}
        >Waitlist</button>
      </div>

      {tab === 'active' && <ActiveMembersTab branchId={branchId} tempPackages={tempPackages} permPackages={permPackages} />}
      {tab === 'new' && (
        <NewMembershipForm
          branchId={branchId} onCreated={() => setTab('active')}
          tempPackages={tempPackages} permPackages={permPackages} signups={signups}
        />
      )}
      {tab === 'locker' && <LockerTab branchId={branchId} />}
      {tab === 'waitlist' && <WaitlistTab branchId={branchId} />}
    </>
  )
}
