(function (global) {
  function fmtTime(iso) {
    if (!iso) return '-';
    try {
      return new Date(iso).toLocaleString();
    } catch {
      return iso;
    }
  }

  function toLocalYmd(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Kampala',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(d);
    } catch {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }
  }

  function applyDatePreset(preset, fromInput, toInput) {
    const now = new Date();
    const today = toLocalYmd(now.toISOString());
    if (preset === 'today') {
      fromInput.value = today;
      toInput.value = today;
    } else if (preset === '7d') {
      const d7 = new Date(now.getTime() - 6 * 86400000);
      fromInput.value = toLocalYmd(d7.toISOString());
      toInput.value = today;
    } else if (preset === 'month') {
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      fromInput.value = toLocalYmd(first.toISOString());
      toInput.value = today;
    } else {
      fromInput.value = '';
      toInput.value = '';
    }
  }

  function isAuthorisedStatus(status) {
    return ['AUTHORISED_FOR_WORK', 'PENDING_STAGE3', 'FINAL_VALIDATED_OK'].includes(status);
  }

  function isRejectedOrHold(status) {
    return ['STAGE1_REJECTED', 'STAGE2_REJECTED', 'STAGE3_NOT_OK'].includes(status);
  }

  function matchesStatusFilter(record, statusFilter) {
    const s = record.overallStatus;
    if (!statusFilter) return true;
    if (statusFilter === 'AUTHORISED') return isAuthorisedStatus(s);
    if (statusFilter === 'REJECTED') return isRejectedOrHold(s);
    return s === statusFilter;
  }

  function filterBaseRecords(records, { fromDate, toDate, ptwType, search }) {
    const q = String(search || '').trim().toLowerCase();
    return (records || []).filter((r) => {
      const recDay = toLocalYmd(r.createdAt);
      if (fromDate && recDay < fromDate) return false;
      if (toDate && recDay > toDate) return false;
      if (ptwType && r.ptwType !== ptwType) return false;
      if (q) {
        const hay = `${r.ptwRefNumber || ''} ${r.id || ''} ${r.siteId || ''} ${r.siteName || ''} ${r.fileName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function computeKpiCounts(baseFilteredRecords) {
    return {
      total: baseFilteredRecords.length,
      pendingStage1: baseFilteredRecords.filter((r) => r.overallStatus === 'PENDING_STAGE1').length,
      pendingStage2: baseFilteredRecords.filter((r) => r.overallStatus === 'PENDING_STAGE2').length,
      totalAuthorised: baseFilteredRecords.filter((r) => isAuthorisedStatus(r.overallStatus)).length,
      auditedOk: baseFilteredRecords.filter((r) => r.overallStatus === 'FINAL_VALIDATED_OK').length,
      rejectedOrHold: baseFilteredRecords.filter((r) => isRejectedOrHold(r.overallStatus)).length,
      lockedNoAction: baseFilteredRecords.filter((r) => r.overallStatus === 'LOCKED_NO_ACTION').length
    };
  }

  function renderKpiGrid(containerEl, counts, activeStatus, onClickHandlerName) {
    const cards = [
      { key: '', label: 'Total PTW', value: counts.total, color: '#f1f5f9', hint: 'Show all filtered PTWs' },
      { key: 'PENDING_STAGE1', label: 'Pending Approver', value: counts.pendingStage1, color: '#fcd34d', hint: 'Click to view Stage 1 pending' },
      { key: 'PENDING_STAGE2', label: 'Pending Authoriser', value: counts.pendingStage2, color: '#fdba74', hint: 'Click to view Stage 2 pending' },
      { key: 'AUTHORISED', label: 'Total Authorised', value: counts.totalAuthorised, color: '#86efac', hint: 'Click to view all Authorised' },
      { key: 'FINAL_VALIDATED_OK', label: 'Audited OK', value: counts.auditedOk, color: '#93c5fd', hint: 'Click to view Audited OK' },
      { key: 'REJECTED', label: 'Rejected / Hold', value: counts.rejectedOrHold, color: '#fca5a5', hint: 'Click to view Rejected / Hold' },
      { key: 'LOCKED_NO_ACTION', label: 'Locked (No Action)', value: counts.lockedNoAction, color: '#cbd5e1', hint: 'Unattended same day — frozen' }
    ];

    containerEl.innerHTML = cards
      .map((card) => {
        const isActive = (activeStatus || '') === card.key;
        return `
          <button type="button" class="kpi kpi-btn ${isActive ? 'kpi-active' : ''}" onclick="${onClickHandlerName}('${card.key}')" title="${card.hint}">
            <div class="num" style="color:${card.color};">${card.value}</div>
            <div class="lbl">${card.label}</div>
            <div class="kpi-sub">${card.hint}</div>
          </button>
        `;
      })
      .join('');
  }

  function pillForStatus(s) {
    if (!s) return 'pill-info';
    if (['FINAL_VALIDATED_OK', 'AUTHORISED_FOR_WORK', 'PENDING_STAGE3', 'APPROVED', 'APPROVED FOR WORK', 'OK'].includes(s)) return 'pill-ok';
    if (s.includes('REJECT') || s.includes('NOT_OK') || s === 'NOT OK') return 'pill-bad';
    if (s.includes('LOCKED')) return 'pill-locked';
    if (s === 'OPTIONAL_PENDING') return 'pill-info';
    return 'pill-warn';
  }

  function friendlyStatusLabel(s) {
    if (s === 'AUTHORISED_FOR_WORK' || s === 'PENDING_STAGE3') return 'AUTHORISED FOR WORK';
    if (s === 'FINAL_VALIDATED_OK') return 'AUDITED OK';
    if (s === 'LOCKED_NO_ACTION') return 'LOCKED FOR NO ACTION';
    return s;
  }

  global.PTWCommon = {
    fmtTime,
    toLocalYmd,
    applyDatePreset,
    isAuthorisedStatus,
    isRejectedOrHold,
    matchesStatusFilter,
    filterBaseRecords,
    computeKpiCounts,
    renderKpiGrid,
    pillForStatus,
    friendlyStatusLabel
  };
})(window);
