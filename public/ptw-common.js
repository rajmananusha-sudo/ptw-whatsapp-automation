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
    if (/\bINNOVIS\b/.test(upper)) return 'INNOVIS';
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

  function isSiteExcExcluded(siteDepths, siteId) {
    const info = siteDepths && siteDepths[siteId];
    if (!info) return false;
    return Boolean(
      info.excExcluded === true ||
      (info.foundationDepthM !== null && info.foundationDepthM !== undefined && Number(info.foundationDepthM) < 1.8)
    );
  }

  function computeSiteCompliance(records, siteDepths) {
    const depths = siteDepths || {};
    const siteMap = new Map();
    for (const r of records || []) {
      const siteId = String(r.siteId || 'UNKNOWN').trim();
      if (!siteMap.has(siteId)) {
        const excExcluded = isSiteExcExcluded(depths, siteId);
        const depthInfo = depths[siteId];
        siteMap.set(siteId, {
          siteId,
          siteName: r.siteName || '-',
          buildPartner: extractBuildPartner(r) || 'UNKNOWN',
          excExcluded,
          foundationDepthM: depthInfo ? depthInfo.foundationDepthM : null,
          excAuth: 0,
          excTotal: 0,
          hgtAuth: 0,
          hgtTotal: 0,
          elcAuth: 0,
          elcTotal: 0,
          totalAuth: 0,
          totalRaised: 0
        });
      }
      const s = siteMap.get(siteId);
      if ((!s.siteName || s.siteName === '-') && r.siteName) s.siteName = r.siteName;
      if (s.buildPartner === 'UNKNOWN') {
        const p = extractBuildPartner(r);
        if (p) s.buildPartner = p;
      }
      const auth = isAuthorisedStatus(r.overallStatus);
      s.totalRaised += 1;
      if (auth) s.totalAuth += 1;

      if (r.ptwType === 'Excavation PTW') {
        s.excTotal += 1;
        if (auth) s.excAuth += 1;
      } else if (r.ptwType === 'Height PTW') {
        s.hgtTotal += 1;
        if (auth) s.hgtAuth += 1;
      } else if (r.ptwType === 'Electrical PTW') {
        s.elcTotal += 1;
        if (auth) s.elcAuth += 1;
      }
    }

    const sites = Array.from(siteMap.values()).map((s) => {
      const excRequired = s.excExcluded ? 0 : 2;
      const totalRequired = s.excExcluded ? 4 : 6;
      const relevantAuth = s.excExcluded ? (s.hgtAuth + s.elcAuth) : s.totalAuth;
      const score = (s.excExcluded ? 0 : Math.min(s.excAuth, 2)) + Math.min(s.hgtAuth, 2) + Math.min(s.elcAuth, 2);
      const compliancePct = Math.round((score / totalRequired) * 100);
      const excOk = s.excExcluded ? true : s.excAuth >= 2;
      const compliant = excOk && s.hgtAuth >= 2 && s.elcAuth >= 2 && relevantAuth >= totalRequired;
      return { ...s, excRequired, totalRequired, relevantAuth, compliancePct, compliant };
    });

    sites.sort((a, b) => {
      if (a.compliant !== b.compliant) return a.compliant ? -1 : 1;
      if (b.compliancePct !== a.compliancePct) return b.compliancePct - a.compliancePct;
      return a.siteId.localeCompare(b.siteId);
    });

    const partnerMap = new Map();
    for (const s of sites) {
      const p = s.buildPartner || 'UNKNOWN';
      if (!partnerMap.has(p)) {
        partnerMap.set(p, {
          buildPartner: p,
          totalSites: 0,
          compliantSites: 0,
          nonCompliantSites: 0,
          totalRaised: 0,
          totalAuth: 0,
          excAuth: 0,
          hgtAuth: 0,
          elcAuth: 0
        });
      }
      const g = partnerMap.get(p);
      g.totalSites += 1;
      if (s.compliant) g.compliantSites += 1;
      else g.nonCompliantSites += 1;
      g.totalRaised += s.totalRaised;
      g.totalAuth += s.totalAuth;
      g.excAuth += s.excAuth;
      g.hgtAuth += s.hgtAuth;
      g.elcAuth += s.elcAuth;
    }

    const partners = Array.from(partnerMap.values())
      .map((g) => ({
        ...g,
        siteCompliancePct: g.totalSites > 0 ? Math.round((g.compliantSites / g.totalSites) * 100) : 0,
        ptwAuthPct: g.totalRaised > 0 ? Math.round((g.totalAuth / g.totalRaised) * 100) : 0
      }))
      .sort((a, b) => b.siteCompliancePct - a.siteCompliancePct || b.ptwAuthPct - a.ptwAuthPct);

    const totalSites = sites.length;
    const compliantSites = sites.filter((s) => s.compliant).length;
    const nonCompliantSites = totalSites - compliantSites;
    const siteCompliancePct = totalSites > 0 ? Math.round((compliantSites / totalSites) * 100) : 0;

    return {
      summary: { totalSites, compliantSites, nonCompliantSites, siteCompliancePct },
      sites,
      partners
    };
  }

  function extractBoqStage(r) {
    if (r?.boqStage) return r.boqStage;
    const s = `${r?.boqType || ''} ${r?.boqRefNumber || ''} ${r?.fileName || ''}`.toLowerCase();
    if (/(?:^|[^a-z])casting(?:[^a-z]|$)/.test(s)) return 'Casting';
    if (/(?:^|[^a-z])rfai(?:[^a-z]|$)/.test(s)) return 'RFAI';
    if (/(?:^|[^a-z])fat(?:[^a-z]|$)/.test(s)) return 'FAT';
    return 'Grid';
  }

  function filterBoqRecords(records, { fromDate, toDate, boqStage, buildPartner, status, search } = {}) {
    const q = String(search || '').trim().toLowerCase();
    return (records || []).filter((r) => {
      const recDay = toLocalYmd(r.createdAt);
      if (fromDate && recDay < fromDate) return false;
      if (toDate && recDay > toDate) return false;
      if (boqStage && extractBoqStage(r) !== boqStage) return false;
      const p = extractBuildPartner(r);
      if (buildPartner && p !== buildPartner) return false;
      if (status && r.overallStatus !== status) return false;
      if (q) {
        const hay = `${r.boqRefNumber || ''} ${r.siteId || ''} ${r.siteName || ''} ${p} ${r.fileName || ''} ${extractBoqStage(r)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  global.PTWCommon = {
    fmtTime,
    toLocalYmd,
    applyDatePreset,
    extractBuildPartner,
    extractBoqStage,
    filterBoqRecords,
    syncPartnerOptions,
    isAuthorisedStatus,
    isRejectedOrHold,
    matchesStatusFilter,
    filterBaseRecords,
    computeKpiCounts,
    computeSiteCompliance,
    renderKpiGrid,
    pillForStatus,
    friendlyStatusLabel
  };
})(window);
