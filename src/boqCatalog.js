const path = require('path');
const CATALOG_ITEMS = require('./boqCatalogData.json');

const BOQ_EMAIL_RECIPIENTS = [
  'rajendra.singh1@industowers.com',
  'A-Allan.Lochaim@industowers.com',
  'Hamza.Yiga@industowers.com',
  'Afzal.A@industowers.com',
  'QESH.uganda@industowers.com'
];

const APPROVED_BOQ_FOLDER_NAME = 'Approved BOQ Checksheets';
const BOQ_EXCEL_FILENAME = 'BOQ_Workflow_Summary_Report.xlsx';

/**
 * Normalize any Uganda mobile number into +256XXXXXXXXX format.
 * Examples:
 *  "0772594748" -> "+256772594748"
 *  "772594748" -> "+256772594748"
 *  "256 772 594 748" -> "+256772594748"
 *  "+256-772-594748" -> "+256772594748"
 */
function normalizeUgandaPhone(raw) {
  let digits = String(raw || '').replace(/[^\d]/g, '');
  if (!digits) return '';
  // Strip leading 00 if someone wrote 00256...
  if (digits.startsWith('00256')) digits = digits.slice(2);
  if (digits.startsWith('2560') && digits.length >= 13) {
    digits = '256' + digits.slice(4);
  }
  if (digits.startsWith('256') && digits.length >= 12) {
    const sub = digits.slice(3, 12);
    if (sub.length === 9) return `+256${sub}`;
  }
  if (digits.startsWith('0') && digits.length === 10) {
    return `+256${digits.slice(1)}`;
  }
  if (digits.length === 9 && /^[37]/.test(digits)) {
    return `+256${digits}`;
  }
  return '';
}

function extractBoqStage(source = '') {
  const s = String(source || '').toLowerCase();
  if (/(?:^|[^a-z])casting(?:[^a-z]|$)/.test(s)) return 'Casting';
  if (/(?:^|[^a-z])rfai(?:[^a-z]|$)/.test(s)) return 'RFAI';
  if (/(?:^|[^a-z])fat(?:[^a-z]|$)/.test(s)) return 'FAT';
  return 'Grid';
}

function classifyBoqFile(filePath) {
  const base = path.basename(filePath || '').toLowerCase();
  if (!base.endsWith('.pdf')) return null;
  if (base.startsWith('~$') || base.includes('.tmp')) return null;
  if (!base.startsWith('ug-')) return null;
  if (base.includes('grid boq') || base.includes('grid_boq') || /(?:^|[^a-z])boq(?:[^a-z]|$)/.test(base)) {
    const stage = extractBoqStage(base);
    return `${stage} BOQ`;
  }
  return null;
}

function createInitialBoqItems() {
  return CATALOG_ITEMS.map((c) => ({
    sn: c.sn,
    itemCode: c.itemCode,
    description: c.description,
    unit: c.unit,
    uom: c.uom,
    unitPrice: Number(c.unitPrice || 0),
    validateBy: c.validateBy,
    includeInLabour: Boolean(c.includeInLabour),
    autoLabour: Boolean(c.autoLabour),
    labourRate: Number(c.labourRate || 0),
    submittedQty: 0,
    submittedAmount: 0,
    qeQty: 0,
    qeAmount: 0,
    qeRemark: '',
    deQty: 0,
    deAmount: 0,
    deRemark: ''
  }));
}

function recalculateBoqTotals(items) {
  let labourBaseSub = 0;
  let labourBaseQe = 0;
  let labourBaseDe = 0;

  let nonLabourSub = 0;
  let nonLabourQe = 0;
  let nonLabourDe = 0;

  for (const it of items) {
    if (it.autoLabour) continue;
    const price = Number(it.unitPrice || 0);
    const sq = Math.max(0, Number(it.submittedQty || 0));
    const qq = Math.max(0, Number(it.qeQty ?? sq));
    const dq = Math.max(0, Number(it.deQty ?? qq));

    it.submittedQty = sq;
    it.qeQty = qq;
    it.deQty = dq;

    it.submittedAmount = Math.round(sq * price);
    it.qeAmount = Math.round(qq * price);
    it.deAmount = Math.round(dq * price);

    nonLabourSub += it.submittedAmount;
    nonLabourQe += it.qeAmount;
    nonLabourDe += it.deAmount;

    if (it.includeInLabour) {
      labourBaseSub += it.submittedAmount;
      labourBaseQe += it.qeAmount;
      labourBaseDe += it.deAmount;
    }
  }

  let labourSubmitted = 0;
  let labourQe = 0;
  let labourDe = 0;

  for (const it of items) {
    if (!it.autoLabour) continue;
    const rate = Number(it.labourRate || 0.18);
    it.submittedQty = labourBaseSub > 0 ? 1 : 0;
    it.qeQty = labourBaseQe > 0 ? 1 : 0;
    it.deQty = labourBaseDe > 0 ? 1 : 0;

    it.submittedAmount = Math.round(labourBaseSub * rate);
    it.qeAmount = Math.round(labourBaseQe * rate);
    it.deAmount = Math.round(labourBaseDe * rate);

    labourSubmitted = it.submittedAmount;
    labourQe = it.qeAmount;
    labourDe = it.deAmount;
  }

  return {
    items,
    totals: {
      submittedTotal: nonLabourSub + labourSubmitted,
      qeTotal: nonLabourQe + labourQe,
      deTotal: nonLabourDe + labourDe,
      finalApprovedTotal: nonLabourDe + labourDe,
      labourSubmitted,
      labourQe,
      labourDe
    }
  };
}

module.exports = {
  CATALOG_ITEMS,
  BOQ_EMAIL_RECIPIENTS,
  APPROVED_BOQ_FOLDER_NAME,
  BOQ_EXCEL_FILENAME,
  normalizeUgandaPhone,
  extractBoqStage,
  classifyBoqFile,
  createInitialBoqItems,
  recalculateBoqTotals
};
