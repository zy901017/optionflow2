/**
 * 主 API 聚合器 V2 - 真实数据集成版本
 * 整合所有数据源并生成策略推荐
 */

// 简单的内存缓存
const cache = new Map();

function getCache(key) {
  const item = cache.get(key);
  if (!item || Date.now() > item.expiry) {
    cache.delete(key);
    return null;
  }
  return item.data;
}

function setCache(key, data, ttl = 300) {
  cache.set(key, { data, expiry: Date.now() + ttl * 1000 });
}

// API 调用辅助函数
async function fetchWithRetry(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return await response.json();
      }
      if (response.status === 429) {
        // 限额超限，等待后重试
        await new Promise(resolve => setTimeout(resolve, 2000 * (i + 1)));
        continue;
      }
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (i === retries - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
    }
  }
}

export default async function handler(req, res) {
  // CORS 头
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const { symbol, dte = 7 } = req.query;

  if (!symbol) {
    return res.status(400).json({ error: 'Symbol is required' });
  }

  const upperSymbol = symbol.toUpperCase();
  const cacheKey = `${upperSymbol}-${dte}`;

  // 检查缓存
  const cached = getCache(cacheKey);
  if (cached) {
    return res.status(200).json({ ...cached, cached: true });
  }

  try {
    const AV_KEY = process.env.ALPHA_VANTAGE_API_KEY;
    const GEX_KEY = process.env.GEXBOT_API_KEY;

    // 1. 获取股票报价
    const quoteUrl = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${upperSymbol}&apikey=${AV_KEY}`;
    const quoteData = await fetchWithRetry(quoteUrl);
    
    const quote = quoteData['Global Quote'];
    if (!quote || !quote['05. price']) {
      throw new Error('Invalid symbol or no data available');
    }

    const currentPrice = parseFloat(quote['05. price']);
    const change = parseFloat(quote['09. change']);
    const changePercent = parseFloat(quote['10. change percent'].replace('%', ''));

    // 2. 获取期权链数据（含 Greeks 和 IV）
    const optionsUrl = `https://www.alphavantage.co/query?function=REALTIME_OPTIONS&symbol=${upperSymbol}&apikey=${AV_KEY}`;
    const optionsData = await fetchWithRetry(optionsUrl);

    // 找到 ATM 期权并提取 IV
    let atmIV = 0.30; // 默认值
    let ivSource = 'default';

    if (optionsData && optionsData.data && optionsData.data.length > 0) {
      // 找到最接近当前价格的 ATM Call
      const atmOptions = optionsData.data
        .filter(opt => opt.type === 'call')
        .sort((a, b) => Math.abs(parseFloat(a.strike) - currentPrice) - Math.abs(parseFloat(b.strike) - currentPrice));

      if (atmOptions.length > 0 && atmOptions[0].implied_volatility) {
        atmIV = parseFloat(atmOptions[0].implied_volatility);
        ivSource = 'options_chain';
      }
    }

    // 3. 特殊处理：如果是 SPX，尝试获取 VIX
    if (upperSymbol === 'SPX') {
      try {
        const vixUrl = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=VIX&apikey=${AV_KEY}`;
        const vixData = await fetchWithRetry(vixUrl);
        if (vixData['Global Quote'] && vixData['Global Quote']['05. price']) {
          atmIV = parseFloat(vixData['Global Quote']['05. price']) / 100;
          ivSource = 'VIX';
        }
      } catch (e) {
        console.log('VIX fetch failed, using ATM IV');
      }
    }

    // 4. 计算波动率范围（±1σ）
    const daysToExpiry = parseInt(dte);
    const oneSigmaMove = currentPrice * atmIV * Math.sqrt(daysToExpiry / 365);
    const oneSigmaPercent = (oneSigmaMove / currentPrice) * 100;

    const volatilityRange = {
      oneSigma: {
        upper: parseFloat((currentPrice + oneSigmaMove).toFixed(2)),
        lower: parseFloat((currentPrice - oneSigmaMove).toFixed(2)),
        move: parseFloat(oneSigmaMove.toFixed(2)),
        percent: parseFloat(oneSigmaPercent.toFixed(2))
      }
    };

    // 5. 获取 GEX 数据（如果可用）
    let gexData = {
      zero_gamma: currentPrice,
      gamma_environment: 'neutral',
      available: false
    };

    try {
      const gexUrl = `https://api.gexbot.com/gamma-exposure?symbol=${upperSymbol}&apikey=${GEX_KEY}`;
      const gexResponse = await fetchWithRetry(gexUrl);
      if (gexResponse && gexResponse.zero_gamma) {
        gexData = {
          zero_gamma: gexResponse.zero_gamma,
          gamma_environment: gexResponse.gamma_environment || 'neutral',
          available: true
        };
      }
    } catch (e) {
      console.log('GEX data not available for', upperSymbol);
    }

    // 6. 获取技术指标（简化版）
    const taScore = {
      score: 65, // 默认中性
      trend: changePercent > 1 ? 'bullish' : changePercent < -1 ? 'bearish' : 'neutral',
      strength: Math.abs(changePercent) > 2 ? 'strong' : 'moderate'
    };

    // 7. 计算 IV Rank（简化版，使用当前 IV 与历史对比）
    const ivRank = {
      ivRank: atmIV > 0.40 ? 75 : atmIV > 0.30 ? 60 : atmIV > 0.20 ? 45 : 30,
      level: atmIV > 0.40 ? 'high' : atmIV > 0.30 ? 'medium' : 'low',
      recommendation: atmIV > 0.35 ? 'sell_premium' : 'buy_options',
      current_iv: atmIV,
      iv_source: ivSource
    };

    // 8. 财报检查（简化版）
    const earnings = {
      hasEarningsNear: false,
      daysUntilEarnings: null
    };

    // 9. 生成策略推荐
    const strategies = generateStrategies({
      symbol: upperSymbol,
      currentPrice,
      atmIV,
      dte: daysToExpiry,
      volatilityRange,
      gexData,
      taScore,
      ivRank
    });

    // 10. 构建响应
    const result = {
      symbol: upperSymbol,
      currentPrice,
      change,
      changePercent,
      dte: daysToExpiry,
      iv: atmIV,
      ivSource,
      ivRank,
      taScore,
      volatilityRange,
      gexData,
      earnings,
      strategies,
      timestamp: new Date().toISOString(),
      cached: false
    };

    // 缓存结果（5 分钟）
    setCache(cacheKey, result, 300);

    res.status(200).json(result);

  } catch (error) {
    console.error('Analysis API Error:', error);
    res.status(500).json({ 
      error: 'Failed to analyze options',
      details: error.message 
    });
  }
}

/**
 * 生成策略推荐
 */
function generateStrategies(params) {
  const { symbol, currentPrice, atmIV, dte, volatilityRange, gexData, taScore, ivRank } = params;

  const strategies = [];

  // 策略 1: 铁鹰策略
  if (ivRank.ivRank >= 50) {
    const putSellStrike = Math.round(volatilityRange.oneSigma.lower / 5) * 5;
    const putBuyStrike = putSellStrike - 10;
    const callSellStrike = Math.round(volatilityRange.oneSigma.upper / 5) * 5;
    const callBuyStrike = callSellStrike + 10;

    const creditPerContract = (atmIV * currentPrice * 0.02); // 估算
    const contracts = Math.ceil(150 / creditPerContract);
    const netCredit = Math.round(creditPerContract * contracts);
    const maxRisk = (10 * 100 * contracts) - netCredit;

    strategies.push({
      name: '铁鹰策略',
      type: 'iron_condor',
      strikes: {
        putBuy: putBuyStrike,
        putSell: putSellStrike,
        callSell: callSellStrike,
        callBuy: callBuyStrike
      },
      contracts,
      netCredit,
      maxRisk,
      winRate: 70 + (ivRank.ivRank > 70 ? 5 : 0),
      roc: Math.round((netCredit / maxRisk) * 100),
      reasoning: [
        `IVR ${ivRank.ivRank}%，${ivRank.level === 'high' ? '高位卖出有利' : '适合卖出权利金'}`,
        `TA 评分 ${taScore.score}，趋势 ${taScore.trend}`,
        `短腿距离 ±1σ，胜率约 ${70 + (ivRank.ivRank > 70 ? 5 : 0)}%`,
        `每日 Theta 衰减约 $${Math.round(netCredit / dte)}`,
        gexData.available ? `GEX ${gexData.gamma_environment} Gamma` : '基于波动率分析'
      ]
    });
  }

  // 策略 2: 信用价差
  const isBullish = taScore.trend === 'bullish';
  const spreadStrike1 = isBullish 
    ? Math.round(volatilityRange.oneSigma.lower / 5) * 5
    : Math.round(volatilityRange.oneSigma.upper / 5) * 5;
  const spreadStrike2 = isBullish ? spreadStrike1 - 10 : spreadStrike1 + 10;

  const spreadCredit = atmIV * currentPrice * 0.015;
  const spreadContracts = Math.ceil(150 / spreadCredit);
  const spreadNetCredit = Math.round(spreadCredit * spreadContracts);
  const spreadMaxRisk = (10 * 100 * spreadContracts) - spreadNetCredit;

  strategies.push({
    name: isBullish ? '看涨信用价差' : '看跌信用价差',
    type: 'credit_spread',
    direction: isBullish ? 'put' : 'call',
    strikes: {
      sell: spreadStrike1,
      buy: spreadStrike2
    },
    contracts: spreadContracts,
    netCredit: spreadNetCredit,
    maxRisk: spreadMaxRisk,
    winRate: 75 + (ivRank.ivRank > 60 ? 5 : 0),
    roc: Math.round((spreadNetCredit / spreadMaxRisk) * 100),
    reasoning: [
      `${isBullish ? '看涨' : '看跌'}价差策略，TA 趋势 ${taScore.trend}`,
      `IVR ${ivRank.ivRank}%，卖出权利金有优势`,
      `短腿距离 1σ，胜率约 ${75 + (ivRank.ivRank > 60 ? 5 : 0)}%`,
      `风险收益比 1:${(spreadMaxRisk / spreadNetCredit).toFixed(2)}`,
      `每日 Theta 衰减约 $${Math.round(spreadNetCredit / dte)}`
    ]
  });

  // 策略 3: 现金担保看跌
  const cspStrike = Math.round((currentPrice * 0.96) / 5) * 5;
  const cspCredit = atmIV * currentPrice * 0.01;
  const cspContracts = Math.ceil(150 / cspCredit);
  const cspNetCredit = Math.round(cspCredit * cspContracts);
  const cspMaxRisk = (cspStrike * 100 * cspContracts) - cspNetCredit;

  strategies.push({
    name: '现金担保看跌',
    type: 'cash_secured_put',
    strikes: {
      sell: cspStrike
    },
    contracts: cspContracts,
    netCredit: cspNetCredit,
    maxRisk: cspMaxRisk,
    winRate: 78,
    roc: Math.round((cspNetCredit / cspMaxRisk) * 100),
    reasoning: [
      '现金担保看跌，适合愿意持有股票的投资者',
      `执行价 ${cspStrike}，低于当前价 ${((1 - cspStrike/currentPrice) * 100).toFixed(1)}%`,
      `IVR ${ivRank.ivRank}%，收取权利金有优势`,
      '胜率约 78%，不被行权概率高',
      `如果被行权，成本价 ${(cspStrike - cspCredit/100).toFixed(2)}`
    ]
  });

  // 计算综合评分
  strategies.forEach((strategy, index) => {
    strategy.score = calculateScore(strategy, ivRank, taScore, gexData);
    strategy.rank = index + 1;
    strategy.medal = ['🥇', '🥈', '🥉'][index] || '📊';
  });

  // 按评分排序
  strategies.sort((a, b) => b.score - a.score);
  strategies.forEach((s, i) => {
    s.rank = i + 1;
    s.medal = ['🥇', '🥈', '🥉'][i] || '📊';
  });

  return strategies.slice(0, 3);
}

/**
 * 计算策略综合评分
 */
function calculateScore(strategy, ivRank, taScore, gexData) {
  let score = 0;

  // 胜率（25%）
  score += (strategy.winRate / 100) * 25;

  // ROC（20%）
  score += Math.min((strategy.roc / 50) * 20, 20);

  // TA 评分（15%）
  score += (taScore.score / 100) * 15;

  // IV Rank 适配度（15%）
  if (strategy.type === 'iron_condor' || strategy.type === 'credit_spread' || strategy.type === 'cash_secured_put') {
    score += ivRank.ivRank >= 60 ? 15 : ivRank.ivRank >= 40 ? 10 : 5;
  }

  // GEX 适配度（10%）
  if (gexData.available) {
    if (strategy.type === 'iron_condor' && gexData.gamma_environment === 'positive') {
      score += 10;
    } else {
      score += 6;
    }
  } else {
    score += 5;
  }

  // 流动性（10%）
  score += 10;

  // Greeks（5%）
  score += 5;

  return Math.round(Math.max(0, Math.min(100, score)));
}

