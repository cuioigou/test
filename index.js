'use strict';

const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// --- Runtime Configuration (All secrets & asset endpoints loaded from env) ---
const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 3000);
const FILE_PATH = process.env.FILE_PATH || './tmp';
const PROJECT_URL = (process.env.PROJECT_URL || '').trim();
const UUID = (process.env.UUID || '').trim();
const ARGO_DOMAIN = (process.env.ARGO_DOMAIN || '').trim();
const ARGO_AUTH = (process.env.ARGO_AUTH || '').trim();
const ARGO_PORT = Number(process.env.ARGO_PORT || 8001);
const SUB_PREFIX = (process.env.SUB_PREFIX || '').trim().replace(/^\/+|\/+$/g, '');
const NAME = (process.env.NAME || '').trim();

const XRAY_BIN = process.env.XRAY_BIN || '/usr/local/bin/xray';
const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || '/usr/local/bin/cloudflared';

const DEFAULT_AUX_CFG = {
  auIp: (process.env.STATIC_AU_IP || '').trim(),
  auUuid: (process.env.STATIC_AU_UUID || '').trim(),
  auPbk: (process.env.STATIC_AU_PBK || '').trim(),
  auSid: (process.env.STATIC_AU_SID || '').trim(),
  auHy2Pass: (process.env.STATIC_AU_HY2_PASS || '').trim(),
  jpHost: (process.env.STATIC_JP_HOST || '').trim(),
  jpUuid: (process.env.STATIC_JP_UUID || '').trim(),
  jpPath: (process.env.STATIC_JP_PATH || '').trim(),
  tunExcludeExtra: (process.env.TUN_EXCLUDE_EXTRA || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};

// Verified Cloudflare edge endpoints (2026-11-28 CBN WLAN 2MB benchmark: 428-552 KB/s)
const CF_ENDPOINTS = [
  { ip: '172.67.73.14', label: '官方Anycast' },
  { ip: '172.64.67.117', label: '高速优选1' },
  { ip: '162.159.0.1', label: '电信优选' },
  { ip: '104.16.242.139', label: '联通优选' },
  { ip: '104.19.148.175', label: '高速优选2' },
];

const STUN_DOMAINS = [
  'stun.l.google.com',
  'stun1.l.google.com',
  'stun2.l.google.com',
  'stun3.l.google.com',
  'stun4.l.google.com',
  'stun.cloudflare.com',
  'stun.stunprotocol.org',
  'global.stun.twilio.com',
  'stun.nextcloud.com',
  'stun.voipbuster.com',
];

const AU_MEDIA_DOMAINS = [
  'sbs.com.au',
  'sbsondemand.com.au',
  'sbsod.com',
  'videocdn-sbs.akamaized.net',
  'sbs-live.akamaized.net',
  'sbs-live-dai.akamaized.net',
  'sbs-vod-prod-01.akamaized.net',
  'sbs-vod-dai-prod-01.akamaized.net',
  'sbsvodns-vh.akamaihd.net',
  'sbsvoddai-vh.akamaihd.net',
  'theplatform.com',
  '9now.com.au',
  'nine.com.au',
  'nineentertainment.com.au',
  'nineentertainmentco.com.au',
  'ninemediaroom.com.au',
  'ninemsn.com.au',
  'p-9now.akamaized.net',
  '9now-livestreams.akamaized.net',
  '9now-livestreams-hd-t.akamaized.net',
  '7plus.com.au',
  'sevenwestmedia.com.au',
  'swm.digital',
  'seven.demdex.net',
  'npc-live-sevennetwork.akamaized.net',
  '7plus-sevennetwork.akamaized.net',
  'iview.abc.net.au',
  'abc.net.au',
  'abcforkids.net.au',
  'abc-iview-mediapackagestreams-2.akamaized.net',
  '10play.com.au',
  'ten.com.au',
  'networkten.com.au',
  'stan.com.au',
  'stan.video',
  'live01-stan.akamaized.net',
  'live02-stan.akamaized.net',
  'binge.com.au',
  'kayosports.com.au',
  'streamotion.com.au',
  'optus.com.au',
  'optusdigital.com',
  'optusnet.com.au',
  'optussport.tv',
  'optusvideo.tv',
];

// Explicit private/reserved CIDRs for Xray SSRF blocking (zero dependency on geoip.dat)
const PRIVATE_AND_RESERVED_CIDRS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/128',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
];

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

function parseHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return '';
  }
}

function buildXrayConfig(uuid, argoPort) {
  return {
    log: { loglevel: 'none' },
    inbounds: [
      {
        port: argoPort,
        protocol: 'vless',
        settings: {
          clients: [{ id: uuid }],
          decryption: 'none',
          fallbacks: [
            { dest: 3001 },
            { path: '/vless-argo', dest: 3002 },
            { path: '/vmess-argo', dest: 3003 },
            { path: '/trojan-argo', dest: 3004 },
          ],
        },
        streamSettings: { network: 'tcp' },
      },
      {
        port: 3001,
        listen: '127.0.0.1',
        protocol: 'vless',
        settings: { clients: [{ id: uuid }], decryption: 'none' },
        streamSettings: { network: 'tcp', security: 'none' },
      },
      {
        port: 3002,
        listen: '127.0.0.1',
        protocol: 'vless',
        settings: { clients: [{ id: uuid, level: 0 }], decryption: 'none' },
        streamSettings: { network: 'ws', security: 'none', wsSettings: { path: '/vless-argo' } },
        sniffing: { enabled: true, destOverride: ['http', 'tls'], metadataOnly: true },
      },
      {
        port: 3003,
        listen: '127.0.0.1',
        protocol: 'vmess',
        settings: { clients: [{ id: uuid, alterId: 0 }] },
        streamSettings: { network: 'ws', wsSettings: { path: '/vmess-argo' } },
        sniffing: { enabled: true, destOverride: ['http', 'tls'], metadataOnly: true },
      },
      {
        port: 3004,
        listen: '127.0.0.1',
        protocol: 'trojan',
        settings: { clients: [{ password: uuid }] },
        streamSettings: { network: 'ws', security: 'none', wsSettings: { path: '/trojan-argo' } },
        sniffing: { enabled: true, destOverride: ['http', 'tls'], metadataOnly: true },
      },
    ],
    dns: {
      servers: ['1.1.1.1', '8.8.8.8'],
      queryStrategy: 'UseIPv4',
    },
    outbounds: [
      { protocol: 'freedom', tag: 'direct', streamSettings: { sockopt: { domainStrategy: 'UseIPv4' } } },
      { protocol: 'blackhole', tag: 'block' },
    ],
    routing: {
      domainStrategy: 'IPIfNonMatch',
      rules: [
        {
          type: 'field',
          domain: ['localhost', 'ip6-localhost', 'metadata.google.internal'],
          outboundTag: 'block',
        },
        {
          type: 'field',
          ip: PRIVATE_AND_RESERVED_CIDRS,
          outboundTag: 'block',
        },
      ],
    },
  };
}

async function getMetaInfo() {
  try {
    const res1 = await axios.get('https://ipapi.co/json/', { timeout: 3000 });
    if (res1.data && res1.data.country_code && res1.data.org) {
      return `${res1.data.country_code}_${res1.data.org}`;
    }
  } catch {
    try {
      const res2 = await axios.get('http://ip-api.com/json/', { timeout: 3000 });
      if (res2.data && res2.data.status === 'success' && res2.data.countryCode && res2.data.org) {
        return `${res2.data.countryCode}_${res2.data.org}`;
      }
    } catch {
      // Fallback below
    }
  }
  return 'US_OVH SAS';
}

function buildStaticAuxProxies(aux) {
  const auxYaml = [];
  const auNames = [];
  const jpNames = [];
  const jpProxies = [];

  if (aux.auIp && aux.auUuid && aux.auPbk && aux.auSid) {
    const name = '🇦🇺 AWS-悉尼 (Reality)';
    auNames.push(name);
    auxYaml.push([
      `  - name: ${JSON.stringify(name)}`,
      '    type: vless',
      `    server: ${aux.auIp}`,
      '    port: 443',
      `    uuid: ${aux.auUuid}`,
      '    network: tcp',
      '    tls: true',
      '    udp: true',
      '    flow: xtls-rprx-vision',
      '    servername: itunes.apple.com',
      '    reality-opts:',
      `      public-key: ${aux.auPbk}`,
      `      short-id: ${aux.auSid}`,
      '    client-fingerprint: chrome',
    ].join('\n'));
  }

  if (aux.auIp && aux.auHy2Pass) {
    const name = '🇦🇺 AWS-悉尼 (Hysteria2)';
    auNames.push(name);
    auxYaml.push([
      `  - name: ${JSON.stringify(name)}`,
      '    type: hysteria2',
      `    server: ${aux.auIp}`,
      '    port: 443',
      `    password: ${aux.auHy2Pass}`,
      '    sni: itunes.apple.com',
      '    skip-cert-verify: true',
    ].join('\n'));
  }

  if (aux.jpHost && aux.jpUuid && aux.jpPath) {
    for (const ep of CF_ENDPOINTS) {
      jpProxies.push({ name: `🇯🇵 日本东京-Vercel (${ep.label})`, server: ep.ip });
    }
    jpProxies.push({ name: '🇯🇵 日本东京-Vercel (域名直连)', server: aux.jpHost });

    for (const jp of jpProxies) {
      jpNames.push(jp.name);
      auxYaml.push([
        `  - name: ${JSON.stringify(jp.name)}`,
        '    type: vless',
        `    server: ${jp.server}`,
        '    port: 443',
        `    uuid: ${aux.jpUuid}`,
        '    cipher: none',
        '    udp: true',
        '    tls: true',
        '    skip-cert-verify: false',
        '    client-fingerprint: chrome',
        `    servername: ${aux.jpHost}`,
        '    network: ws',
        '    ws-opts:',
        `      path: ${JSON.stringify(aux.jpPath)}`,
        '      headers:',
        `        Host: ${aux.jpHost}`,
        '      heartbeat-interval: 20',
      ].join('\n'));
    }
  }

  return { auxYaml, jpNames, auNames, jpProxies };
}

function buildClashYaml(nodePrefix, argoDomain, uuid, opts = {}) {
  const aux = { ...DEFAULT_AUX_CFG, ...(opts.aux || {}) };
  const projectUrl = (opts.projectUrl !== undefined ? opts.projectUrl : PROJECT_URL).trim();

  const proxyBlocks = [];
  const vlessNames = [];
  const trojanNames = [];
  const vmessNames = [];

  for (const ep of CF_ENDPOINTS) {
    const baseTag = `${nodePrefix}-${ep.label}`;
    const vlessName = `${baseTag}-VLESS`;
    const trojanName = `${baseTag}-Trojan`;
    const vmessName = `${baseTag}-VMess`;

    vlessNames.push(vlessName);
    trojanNames.push(trojanName);
    vmessNames.push(vmessName);

    proxyBlocks.push([
      `  - name: ${JSON.stringify(vlessName)}`,
      '    type: vless',
      `    server: ${ep.ip}`,
      '    port: 443',
      `    uuid: ${uuid}`,
      '    cipher: none',
      '    udp: true',
      '    tls: true',
      '    skip-cert-verify: false',
      '    client-fingerprint: chrome',
      `    servername: ${argoDomain}`,
      '    network: ws',
      '    ws-opts:',
      '      path: "/vless-argo"',
      '      headers:',
      `        Host: ${argoDomain}`,
      '      heartbeat-interval: 20',
    ].join('\n'));

    proxyBlocks.push([
      `  - name: ${JSON.stringify(trojanName)}`,
      '    type: trojan',
      `    server: ${ep.ip}`,
      '    port: 443',
      `    password: ${uuid}`,
      '    udp: true',
      '    skip-cert-verify: false',
      '    client-fingerprint: chrome',
      `    sni: ${argoDomain}`,
      '    network: ws',
      '    ws-opts:',
      '      path: "/trojan-argo"',
      '      headers:',
      `        Host: ${argoDomain}`,
      '      heartbeat-interval: 20',
    ].join('\n'));

    proxyBlocks.push([
      `  - name: ${JSON.stringify(vmessName)}`,
      '    type: vmess',
      `    server: ${ep.ip}`,
      '    port: 443',
      `    uuid: ${uuid}`,
      '    alterId: 0',
      '    cipher: auto',
      '    udp: true',
      '    tls: true',
      '    skip-cert-verify: false',
      '    client-fingerprint: chrome',
      `    servername: ${argoDomain}`,
      '    network: ws',
      '    ws-opts:',
      '      path: "/vmess-argo"',
      '      headers:',
      `        Host: ${argoDomain}`,
      '      heartbeat-interval: 20',
    ].join('\n'));
  }

  const { auxYaml, jpNames, auNames } = buildStaticAuxProxies(aux);
  proxyBlocks.push(...auxYaml);

  const usAllNames = [...vlessNames, ...trojanNames, ...vmessNames];
  const usAllItems = usAllNames.map((n) => `      - ${JSON.stringify(n)}`).join('\n');
  const usAutoItems = vlessNames.map((n) => `      - ${JSON.stringify(n)}`).join('\n');

  const hasAu = auNames.length > 0;
  const hasTrade = auNames.length > 0 || jpNames.length > 0;
  const tradeTargets = [...auNames, ...jpNames];
  const polyTargets = [...jpNames, '🛡️ 故障转移', ...auNames, 'DIRECT'];

  const auPolicyLines = [];
  if (hasAu) {
    for (let i = 0; i < AU_MEDIA_DOMAINS.length; i += 8) {
      const key = AU_MEDIA_DOMAINS.slice(i, i + 8).map((d) => `${d},+.${d}`).join(',');
      auPolicyLines.push(
        `    ${JSON.stringify(key)}:`,
        '      - "https://1.1.1.1/dns-query#🦘 澳洲媒体"',
        '      - "https://8.8.8.8/dns-query#🦘 澳洲媒体"'
      );
    }
  }

  const projectHost = parseHostname(projectUrl);
  const directInfraList = ['koyeb.app', '+.koyeb.app', argoDomain, `+.${argoDomain}`];
  if (aux.jpHost) directInfraList.push(aux.jpHost, `+.${aux.jpHost}`);

  const directHostRules = [];
  if (projectHost) directHostRules.push(`  - DOMAIN,${projectHost},DIRECT`);
  if (argoDomain && argoDomain !== projectHost) directHostRules.push(`  - DOMAIN,${argoDomain},DIRECT`);
  if (aux.jpHost && aux.jpHost !== argoDomain && aux.jpHost !== projectHost) {
    directHostRules.push(`  - DOMAIN,${aux.jpHost},DIRECT`);
  }

  const tunExclude = [
    ...(aux.auIp ? [`${aux.auIp}/32`] : []),
    ...aux.tunExcludeExtra,
    '192.168.0.0/16',
    '10.0.0.0/8',
    '172.16.0.0/12',
  ];
  const tunExcludeLines = [...new Set(tunExclude)].map((c) => `    - ${c}`);

  const extraGroups = [];
  if (hasAu) {
    extraGroups.push(
      '  - name: "🦘 澳洲媒体"',
      '    type: fallback',
      '    url: http://www.gstatic.com/generate_204',
      '    interval: 180',
      '    lazy: true',
      '    proxies:',
      auNames.map((n) => `      - ${JSON.stringify(n)}`).join('\n'),
      ''
    );
  }
  if (hasTrade) {
    extraGroups.push(
      '  - name: "🎲 预测与交易"',
      '    type: fallback',
      '    url: http://www.gstatic.com/generate_204',
      '    interval: 180',
      '    lazy: true',
      '    proxies:',
      tradeTargets.map((n) => `      - ${JSON.stringify(n)}`).join('\n'),
      '',
      '  - name: "🎯 Polymarket"',
      '    type: select',
      '    proxies:',
      polyTargets.map((n) => `      - ${JSON.stringify(n)}`).join('\n'),
      ''
    );
  }

  const tradePolicyLines = hasTrade ? [
    '    "hyperliquid.xyz,+.hyperliquid.xyz":',
    '      - "https://1.1.1.1/dns-query#🎲 预测与交易"',
    '      - "https://8.8.8.8/dns-query#🎲 预测与交易"',
    '    "polymarket.com,+.polymarket.com":',
    '      - "https://1.1.1.1/dns-query#🎯 Polymarket"',
    '      - "https://8.8.8.8/dns-query#🎯 Polymarket"',
  ] : [];

  const stunRules = STUN_DOMAINS.map((d) => `  - DOMAIN-SUFFIX,${d},🛡️ 故障转移`).join('\n');
  const tradeRules = hasTrade ? [
    '  - DOMAIN-SUFFIX,hyperliquid.xyz,🎲 预测与交易',
    '  - DOMAIN-KEYWORD,hyperliquid,🎲 预测与交易',
    '  - DOMAIN-SUFFIX,polymarket.com,🎯 Polymarket',
    '  - DOMAIN-KEYWORD,polymarket,🎯 Polymarket',
  ] : [];
  const auRules = hasAu ? AU_MEDIA_DOMAINS.map((d) => `  - DOMAIN-SUFFIX,${d},🦘 澳洲媒体`) : [];
  const auDirectRule = aux.auIp ? [`  - IP-CIDR,${aux.auIp}/32,DIRECT,no-resolve`] : [];

  return [
    'port: 7890',
    'socks-port: 7891',
    'mixed-port: 7890',
    'allow-lan: false',
    'mode: rule',
    'log-level: info',
    'ipv6: false',
    'unified-delay: true',
    'tcp-concurrent: true',
    'keep-alive-interval: 30',
    '',
    'tun:',
    '  enable: true',
    '  stack: gvisor',
    '  device: Mihomo',
    '  auto-route: true',
    '  auto-detect-interface: true',
    '  strict-route: false',
    '  route-exclude-address:',
    ...tunExcludeLines,
    '',
    'dns:',
    '  enable: true',
    '  ipv6: false',
    '  enhanced-mode: fake-ip',
    '  fake-ip-range: 198.18.0.1/16',
    '  respect-rules: true',
    '  default-nameserver:',
    '    - 223.5.5.5',
    '    - 119.29.29.29',
    '  proxy-server-nameserver:',
    '    - https://223.5.5.5/dns-query',
    '    - https://dns.alidns.com/dns-query',
    '  nameserver:',
    '    - "https://1.1.1.1/dns-query#🛡️ 故障转移"',
    '    - "https://8.8.8.8/dns-query#🛡️ 故障转移"',
    '  fallback:',
    '    - "https://1.1.1.1/dns-query#🛡️ 故障转移"',
    '    - "https://8.8.8.8/dns-query#🛡️ 故障转移"',
    '  fallback-filter:',
    '    geoip: true',
    '    geoip-code: CN',
    '    ipcidr:',
    '      - 240.0.0.0/4',
    '  nameserver-policy:',
    '    "geosite:cn":',
    '      - https://223.5.5.5/dns-query',
    '      - https://dns.alidns.com/dns-query',
    `    ${JSON.stringify(directInfraList.join(','))}:`,
    '      - https://223.5.5.5/dns-query',
    '      - https://dns.alidns.com/dns-query',
    ...tradePolicyLines,
    ...auPolicyLines,
    '    "ipleak.net,+.ipleak.net":',
    '      - "https://1.1.1.1/dns-query#🛡️ 故障转移"',
    '      - "https://8.8.8.8/dns-query#🛡️ 故障转移"',
    '    "browserleaks.com,+.browserleaks.com":',
    '      - "https://1.1.1.1/dns-query#🛡️ 故障转移"',
    '      - "https://8.8.8.8/dns-query#🛡️ 故障转移"',
    '    "ipinfo.io,+.ipinfo.io":',
    '      - "https://1.1.1.1/dns-query#🛡️ 故障转移"',
    '      - "https://8.8.8.8/dns-query#🛡️ 故障转移"',
    '    "ipify.org,+.ipify.org":',
    '      - "https://1.1.1.1/dns-query#🛡️ 故障转移"',
    '      - "https://8.8.8.8/dns-query#🛡️ 故障转移"',
    '',
    'proxies:',
    proxyBlocks.join('\n'),
    '',
    'proxy-groups:',
    '  - name: "🚀 节点选择"',
    '    type: select',
    '    proxies:',
    '      - "🛡️ 故障转移"',
    '      - "⚡ 自动优选"',
    usAllItems,
    '      - DIRECT',
    '',
    '  - name: "🛡️ 故障转移"',
    '    type: fallback',
    '    url: http://www.gstatic.com/generate_204',
    '    interval: 180',
    '    timeout: 3500',
    '    lazy: true',
    '    proxies:',
    usAutoItems,
    '',
    '  - name: "⚡ 自动优选"',
    '    type: url-test',
    '    url: http://www.gstatic.com/generate_204',
    '    interval: 300',
    '    tolerance: 150',
    '    lazy: true',
    '    proxies:',
    usAutoItems,
    '',
    ...extraGroups,
    'rules:',
    '  - DOMAIN,play.googleapis.com,REJECT',
    ...auDirectRule,
    '  - AND,((NETWORK,udp),(DST-PORT,443)),REJECT',
    '  - DST-PORT,3478,REJECT',
    '  - DST-PORT,19302,REJECT',
    '  - DOMAIN-SUFFIX,browserleaks.com,🚀 节点选择',
    '  - DOMAIN-SUFFIX,ipleak.net,🚀 节点选择',
    '  - DOMAIN-SUFFIX,ipinfo.io,🚀 节点选择',
    '  - DOMAIN-SUFFIX,ipify.org,🚀 节点选择',
    stunRules,
    ...directHostRules,
    ...tradeRules,
    ...auRules,
    '  - GEOIP,LAN,DIRECT,no-resolve',
    '  - GEOSITE,cn,DIRECT',
    '  - GEOIP,CN,DIRECT,no-resolve',
    '  - MATCH,🚀 节点选择',
    '',
  ].join('\n');
}

function buildBase64Links(nodePrefix, argoDomain, uuid, opts = {}) {
  const aux = { ...DEFAULT_AUX_CFG, ...(opts.aux || {}) };
  const links = [];

  for (const ep of CF_ENDPOINTS) {
    const tag = `${nodePrefix}-${ep.label}`;
    const vless = `vless://${uuid}@${ep.ip}:443?encryption=none&security=tls&sni=${argoDomain}&fp=chrome&type=ws&host=${argoDomain}&path=%2Fvless-argo#${encodeURIComponent(tag)}`;
    const vmessObj = {
      v: '2',
      ps: tag,
      add: ep.ip,
      port: '443',
      id: uuid,
      aid: '0',
      scy: 'none',
      net: 'ws',
      type: 'none',
      host: argoDomain,
      path: '/vmess-argo',
      tls: 'tls',
      sni: argoDomain,
      alpn: '',
      fp: 'chrome',
    };
    const vmess = `vmess://${Buffer.from(JSON.stringify(vmessObj)).toString('base64')}`;
    const trojan = `trojan://${uuid}@${ep.ip}:443?security=tls&sni=${argoDomain}&fp=chrome&type=ws&host=${argoDomain}&path=%2Ftrojan-argo#${encodeURIComponent(tag)}`;
    links.push(vless, vmess, trojan);
  }

  if (aux.auIp && aux.auUuid && aux.auPbk && aux.auSid) {
    links.push(
      `vless://${aux.auUuid}@${aux.auIp}:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=itunes.apple.com&fp=chrome&pbk=${aux.auPbk}&sid=${aux.auSid}&type=tcp#${encodeURIComponent('🇦🇺 AWS-悉尼 (Reality)')}`
    );
  }
  if (aux.auIp && aux.auHy2Pass) {
    links.push(
      `hysteria2://${aux.auHy2Pass}@${aux.auIp}:443?sni=itunes.apple.com&insecure=1#${encodeURIComponent('🇦🇺 AWS-悉尼 (Hysteria2)')}`
    );
  }

  const { jpProxies } = buildStaticAuxProxies(aux);
  if (jpProxies.length > 0) {
    const encJpPath = encodeURIComponent(aux.jpPath);
    for (const jp of jpProxies) {
      links.push(
        `vless://${aux.jpUuid}@${jp.server}:443?encryption=none&security=tls&sni=${aux.jpHost}&fp=chrome&type=ws&host=${aux.jpHost}&path=${encJpPath}#${encodeURIComponent(jp.name)}`
      );
    }
  }

  return Buffer.from(links.join('\n') + '\n', 'utf-8').toString('base64') + '\n';
}

function formatClashYamlForRequest(yamlText, req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '').toLowerCase();
  const pcParam = String((req && req.query && req.query.pc) || '').toLowerCase();
  const isDesktopClash =
    pcParam === '1' ||
    pcParam === 'true' ||
    /(clash-verge|clash\.verge|nyanpasu|clash-party)/.test(ua);
  if (isDesktopClash) {
    return yamlText;
  }
  return yamlText.replace(/^[ \t]*- DOMAIN,play\.googleapis\.com,REJECT\r?\n/gm, '');
}

function createApp(state) {
  const app = express();
  app.disable('x-powered-by');

  app.get('/', (_req, res) => {
    res.status(200).set(NO_STORE_HEADERS).type('text/plain').send('ok');
  });

  if (state.subPrefix) {
    const prefix = `/${state.subPrefix}`;
    app.get([`${prefix}/clash`, `${prefix}/clash.yaml`], (req, res) => {
      if (!state.clashYaml) {
        return res.status(503).set(NO_STORE_HEADERS).send('Initializing');
      }
      res.status(200).set({
        ...NO_STORE_HEADERS,
        'Content-Type': 'text/yaml; charset=utf-8',
        'Profile-Update-Interval': '24',
      });
      return res.send(req.method === 'HEAD' ? undefined : formatClashYamlForRequest(state.clashYaml, req));
    });

    app.get(`${prefix}/sub`, (req, res) => {
      if (!state.clashYaml || !state.subBase64) {
        return res.status(503).set(NO_STORE_HEADERS).send('Initializing');
      }
      const target = String(req.query.target || '').toLowerCase();
      const ua = String(req.headers['user-agent'] || '').toLowerCase();
      const isClashUa = /(clash|mihomo|verge|stash|flclash|nyanpasu)/.test(ua) &&
        !/(v2ray|nekobox|shadowrocket|sing-box)/.test(ua);
      const wantClash = target === 'clash' || req.query.clash !== undefined ||
        (target !== 'b64' && target !== 'v2ray' && isClashUa);

      if (wantClash) {
        res.status(200).set({
          ...NO_STORE_HEADERS,
          'Content-Type': 'text/yaml; charset=utf-8',
          'Profile-Update-Interval': '24',
        });
        return res.send(req.method === 'HEAD' ? undefined : formatClashYamlForRequest(state.clashYaml, req));
      }

      res.status(200).set({
        ...NO_STORE_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        'Profile-Update-Interval': '24',
      });
      return res.send(req.method === 'HEAD' ? undefined : state.subBase64);
    });
  }

  app.use((_req, res) => {
    res.status(404).set(NO_STORE_HEADERS).type('text/plain').send('Not Found');
  });

  return app;
}

function spawnManaged(binPath, args, label) {
  const child = spawn(binPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', (chunk) => {
    const msg = chunk.toString('utf-8').trim();
    if (msg) console.error(`[${label}] ${msg.slice(0, 300)}`);
  });
  child.on('exit', (code, signal) => {
    console.error(`[${label}] exited code=${code} signal=${signal}`);
  });
  return child;
}

async function boot() {
  if (!UUID) {
    console.error('FATAL: UUID environment variable is required.');
    process.exit(1);
  }
  if (!ARGO_AUTH || !ARGO_DOMAIN) {
    console.error('FATAL: ARGO_AUTH and ARGO_DOMAIN environment variables are required.');
    process.exit(1);
  }
  if (!SUB_PREFIX) {
    console.warn('WARN: SUB_PREFIX is not set; subscription routes will stay 404 (fail-closed).');
  }
  if (!fs.existsSync(XRAY_BIN) || !fs.existsSync(CLOUDFLARED_BIN)) {
    console.error(`FATAL: Missing binaries (${XRAY_BIN} or ${CLOUDFLARED_BIN}). Build with Dockerfile.`);
    process.exit(1);
  }

  fs.mkdirSync(FILE_PATH, { recursive: true });
  const configPath = path.join(FILE_PATH, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(buildXrayConfig(UUID, ARGO_PORT), null, 2));

  spawnManaged(XRAY_BIN, ['run', '-c', configPath], 'xray');

  let cfArgs;
  if (/^[A-Za-z0-9+/=_-]{100,300}$/.test(ARGO_AUTH)) {
    cfArgs = ['tunnel', '--edge-ip-version', 'auto', '--no-autoupdate', '--protocol', 'http2', 'run', '--token', ARGO_AUTH];
  } else if (ARGO_AUTH.includes('TunnelSecret')) {
    const credPath = path.join(FILE_PATH, 'tunnel.json');
    const ymlPath = path.join(FILE_PATH, 'tunnel.yml');
    const cred = JSON.parse(ARGO_AUTH);
    fs.writeFileSync(credPath, JSON.stringify(cred));
    fs.writeFileSync(ymlPath, [
      `tunnel: ${cred.TunnelID}`,
      `credentials-file: ${credPath}`,
      'protocol: http2',
      'ingress:',
      `  - hostname: ${ARGO_DOMAIN}`,
      `    service: http://localhost:${ARGO_PORT}`,
      '    originRequest:',
      '      noTLSVerify: true',
      '  - service: http_status:404',
      '',
    ].join('\n'));
    cfArgs = ['tunnel', '--edge-ip-version', 'auto', '--config', ymlPath, 'run'];
  } else {
    console.error('FATAL: Unsupported ARGO_AUTH format.');
    process.exit(1);
  }
  spawnManaged(CLOUDFLARED_BIN, cfArgs, 'cloudflared');

  const defaultPrefix = NAME ? `${NAME}-US_OVH SAS` : 'US_OVH SAS';
  const state = {
    subPrefix: SUB_PREFIX,
    clashYaml: buildClashYaml(defaultPrefix, ARGO_DOMAIN, UUID),
    subBase64: buildBase64Links(defaultPrefix, ARGO_DOMAIN, UUID),
  };

  setTimeout(() => {
    try { fs.unlinkSync(configPath); } catch {}
  }, 90000);

  const app = createApp(state);
  app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
    if (PROJECT_URL) {
      setInterval(async () => {
        try {
          const pingRes = await axios.get(PROJECT_URL, { timeout: 8000 });
          console.log(`[Keep-Alive] ${pingRes.status}`);
        } catch (e) {
          console.log(`[Keep-Alive] err: ${e.message}`);
        }
      }, 45000);
    }
  });

  // Refresh ISP label in background without blocking Koyeb's 5s TCP health check
  getMetaInfo().then((isp) => {
    const nodePrefix = NAME ? `${NAME}-${isp}` : isp;
    if (nodePrefix !== defaultPrefix) {
      state.clashYaml = buildClashYaml(nodePrefix, ARGO_DOMAIN, UUID);
      state.subBase64 = buildBase64Links(nodePrefix, ARGO_DOMAIN, UUID);
    }
  }).catch(() => {});
}

if (require.main === module) {
  boot().catch((err) => {
    console.error('Boot failure:', err);
    process.exit(1);
  });
}

module.exports = {
  buildXrayConfig,
  buildClashYaml,
  buildBase64Links,
  createApp,
  CF_ENDPOINTS,
  AU_MEDIA_DOMAINS,
};
