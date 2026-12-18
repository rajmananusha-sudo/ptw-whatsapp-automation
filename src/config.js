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
  const fileName = path.basename(filePath, '.pdf');
  const nameTokens = fileName.split('_');

  let country = parts.length >= 3 ? parts[0] : '';
  let siteId = parts.length >= 2 ? parts[parts.length - 2] : '';
  let siteName = '';

  if (nameTokens.length >= 2) {
    if (!siteId || /^[A-Z]{2}-\d+/i.test(nameTokens[0])) {
      siteId = nameTokens[0];
    }
    if (nameTokens.length >= 3) {
      siteName = nameTokens.slice(1, nameTokens.length - 1).join(' ');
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

module.exports = {
  DEFAULT_ROLES,
  PTW_MATCHERS,
  normalizePhone,
  classifyPtwFile,
  parseSiteMetadata
};
