const path = require('path');

const DEFAULT_ROLES = {
  approvers: [
    { name: 'Afzal Abdulla', role: 'NBH', phone: '+256 752600170' },
    { name: 'Hamza', role: 'DH', phone: '+256 757939986' }
  ],
  authorisers: [
    { name: 'Allan', role: 'DE', phone: '+256 766411210' },
    { name: 'Kassim', role: 'DE', phone: '+256 702010576' },
    { name: 'Andrew', role: 'DE', phone: '+256 704510227' },
    { name: 'Roggers', role: 'DE', phone: '+256 750914117' }
  ],
  validators: [
    { name: 'Afzal Abdulla', role: 'NBH', phone: '+256 752600170' },
    { name: 'Hamza', role: 'DH', phone: '+256 757939986' },
    { name: 'Rajendra', role: 'QH', phone: '+256 752600002' },
    { name: 'Godwin', role: 'QA', phone: '+256 706197868' },
    { name: 'Saibal', role: 'SCMH', phone: '+256 752600648' },
    { name: 'Prashat', role: 'CH', phone: '+256 752600362' }
  ]
};

const PTW_MATCHERS = [
  {
    type: 'Excavation PTW',
    keywords: ['excavation, piling', 'excavation', 'below ground level work permit']
  },
  {
    type: 'Height PTW',
    keywords: ['height work permit']
  },
  {
    type: 'Electrical PTW',
    keywords: ['electrical work permit']
  }
];

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d]/g, '');
}

function classifyPtwFile(filePath) {
  const base = path.basename(filePath || '').toLowerCase();
  if (!base.endsWith('.pdf')) return null;
  if (base.startsWith('~$') || base.includes('.tmp')) return null;

  // Only UG- prefixed PTWs are eligible (skip ZM-, NG-, etc.)
  if (!base.startsWith('ug-')) return null;

  for (const matcher of PTW_MATCHERS) {
    if (matcher.keywords.some((kw) => base.includes(kw))) {
      return matcher.type;
    }
  }
  return null;
}

function parseSiteMetadata(filePath, watchRoot) {
  const rel = path.relative(watchRoot, filePath);
  const parts = rel.split(path.sep).filter(Boolean);
  const baseName = path.basename(filePath, '.pdf');

  // Strip template name & optional _PTW_IIUL_... suffix so siteName stays clean
  const cleanedBase = baseName
    .replace(/_(?:Height Work Permit|Electrical Work Permit|Excavation,\s*Piling).*$/i, '')
    .replace(/_PTW_II[UZN]L_.*$/i, '');
  const nameTokens = cleanedBase.split('_').filter(Boolean);

  let country = parts.length >= 3 ? parts[0] : '';
  let siteId = parts.length >= 2 ? parts[parts.length - 2] : '';
  let siteName = '';

  if (nameTokens.length >= 1 && /^[A-Z]{2}-\d+/i.test(nameTokens[0])) {
    siteId = nameTokens[0];
    if (nameTokens.length >= 2) {
      siteName = nameTokens.slice(1).join(' ');
    }
  } else {
    const rawTokens = baseName.split('_');
    if (rawTokens.length >= 2) {
      if (!siteId || /^[A-Z]{2}-\d+/i.test(rawTokens[0])) {
        siteId = rawTokens[0];
      }
      if (rawTokens.length >= 3) {
        siteName = rawTokens.slice(1, rawTokens.length - 1).join(' ');
      }
    }
  }

  return {
    country: country || (siteId.startsWith('UG-') ? 'Uganda' : siteId.startsWith('ZM-') ? 'Zambia' : 'Unknown'),
    siteId: siteId || 'Unknown',
    siteName: siteName || 'Unknown Site',
    relativePath: rel,
    fileName: path.basename(filePath)
  };
}

function getSiteTimeZone() {
  return process.env.TIMEZONE || 'Africa/Kampala';
}

function getLocalDateYmd(dateInput = new Date(), timeZone = getSiteTimeZone()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

module.exports = {
  DEFAULT_ROLES,
  PTW_MATCHERS,
  normalizePhone,
  classifyPtwFile,
  parseSiteMetadata,
  getSiteTimeZone,
  getLocalDateYmd
};
