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
    return ['STAGE1_REJECTED', 'STAGE2_REJECTED', 'STAGE3_NOT_OK', 'LOCKED_NO_ACTION'].includes(status);
  }

  function matchesStatusFilter(record, statusFilter) {
    const s = record.overallStatus;
    if (!statusFilter || statusFilter === 'PERFORMANCE') return true;
    if (statusFilter === 'AUTHORISED') return isAuthorisedStatus(s);
    if (statusFilter === 'REJECTED') return isRejectedOrHold(s);
    return s === statusFilter;
  }

  function extractBuildPartner(record) {
    if (!record) return '';
    let raw = String(record.buildPartner || '').trim();
    if (!raw) {
      const refParts = String(record.ptwRefNumber || '').split('/');
      if (refParts.length >= 3 && refParts[2]) {
        raw = refParts[2].trim();
      }
    }
    if (!raw && record.fileName) {
      const m = String(record.fileName).match(
        /_PTW_II[UZN]L_(?:HEIGHT|ELECTRICAL|EXCAVATION)_(.+?)_(?:JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)_/i
      );
      if (m && m[1]) raw = m[1].replace(/_+/g, ' ').trim();
    }
    if (!raw) return '';
    const upper = raw.replace(/\s+/g, ' ').trim().toUpperCase();
    if (/\bTESLA\b/.test(upper)) return 'TESLA';
    if (/\bNETIS\b/.test(upper)) return 'NETIS';
    if (/^E\s*TEL\b/.test(upper) || /\bEMERALD\b/.test(upper)) return 'ETEL';
    return upper;
  }

  function syncPartnerOptions(selectEl, records) {
    if (!selectEl) return;
    const currentVal = selectEl.value;
    const partners = Array.from(
      new Set((records || []).map(extractBuildPartner).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));
    const opts = ['<option value="">All Build Partners</option>']
      .concat(partners.map((p) => `<option value="${p}">${p}</option>`))
      .join('');
    if (selectEl.innerHTML !== opts) {
      selectEl.innerHTML = opts;
      if (currentVal && partners.includes(currentVal)) {
        selectEl.value = currentVal;
      }
    }
  }

  function filterBaseRecords(records, { fromDate, toDate, ptwType, buildPartner, search }) {
    const q = String(search || '').trim().toLowerCase();
    return (records || []).filter((r) => {
      const recDay = toLocalYmd(r.createdAt);
      if (fromDate && recDay < fromDate) return false;
      if (toDate && recDay > toDate) return false;
      if (ptwType && r.ptwType !== ptwType) return false;
      const partner = extractBuildPartner(r);
      if (buildPartner && partner !== buildPartner) return false;
      if (q) {
        const hay = `${r.ptwRefNumber || ''} ${r.id || ''} ${r.siteId || ''} ${r.siteName || ''} ${partner} ${r.fileName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function computeKpiCounts(baseFilteredRecords) {
    const total = baseFilteredRecords.length;
    const totalAuthorised = baseFilteredRecords.filter((r) => isAuthorisedStatus(r.overallStatus)).length;
    const ptwPerformance = total > 0 ? Math.round((totalAuthorised / total) * 100) : 0;
    return {
      total,
      pendingStage1: baseFilteredRecords.filter((r) => r.overallStatus === 'PENDING_STAGE1').length,
      pendingStage2: baseFilteredRecords.filter((r) => r.overallStatus === 'PENDING_STAGE2').length,
      totalAuthorised,
      auditedOk: baseFilteredRecords.filter((r) => r.overallStatus === 'FINAL_VALIDATED_OK').length,
      rejectedOrHold: baseFilteredRecords.filter((r) => isRejectedOrHold(r.overallStatus)).length,
      ptwPerformance
    };
  }

  function renderKpiGrid(containerEl, counts, activeStatus, onClickHandlerName) {
    const cards = [
      { key: '', label: 'Total PTW', value: counts.total, color: '#f1f5f9', span: 3, clickable: true },
      { key: 'PENDING_STAGE1', label: 'Pending Approver', value: counts.pendingStage1, color: '#fcd34d', span: 3, clickable: true },
      { key: 'PENDING_STAGE2', label: 'Pending Authoriser', value: counts.pendingStage2, color: '#fdba74', span: 3, clickable: true },
      { key: 'AUTHORISED', label: 'Total Authorised', value: counts.totalAuthorised, color: '#86efac', span: 3, clickable: true },
      { key: 'FINAL_VALIDATED_OK', label: 'Audited OK', value: counts.auditedOk, color: '#93c5fd', span: 4, clickable: true },
      { key: 'REJECTED', label: 'Rejected / Hold', value: counts.rejectedOrHold, color: '#fca5a5', span: 4, clickable: true },
      { key: 'PERFORMANCE', label: 'PTW Performance', value: `${counts.ptwPerformance}%`, color: '#38bdf8', span: 4, clickable: false }
    ];

    containerEl.innerHTML = cards
      .map((card) => {
        const spanClass = card.span === 4 ? 'kpi-span-4' : 'kpi-span-3';
        if (!card.clickable) {
          return `
            <div class="kpi kpi-perf ${spanClass}" title="Total Authorised / Total PTW (%)">
              <div class="num" style="color:${card.color};">${card.value}</div>
              <div class="lbl">${card.label}</div>
            </div>
          `;
        }
        const isActive = (activeStatus || '') === card.key;
        return `
          <button type="button" class="kpi kpi-btn ${spanClass} ${isActive ? 'kpi-active' : ''}" onclick="${onClickHandlerName}('${card.key}')">
            <div class="num" style="color:${card.color};">${card.value}</div>
            <div class="lbl">${card.label}</div>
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
    extractBuildPartner,
    syncPartnerOptions,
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
