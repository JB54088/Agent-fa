/**
 * 「大厂」口径：按人们普遍认知的互联网 / 科技 / 终端 / 新能源头部公司名单做关键词匹配。
 *
 * 之前只用 organizations.organization_type 判断（互联网公司 / 科技企业 / 知名企业），
 * 但真实导入的数据里这类字段经常是「招聘单位」或者为空，导致拼多多、小米这些明明是大厂却筛不出来。
 * 所以这里维护一份可读的关键词名单，前后端共用：
 *   - 后端：拼成 SQL 的 ilike 条件（organizations.name）
 *   - 前端：命中公司名时按大厂处理
 *
 * 名单按主题分组，新增公司直接加关键词即可（中英文别名都写上）。
 */
export const BIG_TECH_KEYWORDS: string[] = [
  // 互联网 / 内容 / 电商
  "字节跳动", "字节", "抖音", "TikTok", "ByteDance",
  "腾讯", "Tencent",
  "阿里巴巴", "阿里", "淘宝", "天猫", "Alibaba", "蚂蚁", "支付宝", "Ant Group",
  "百度", "Baidu",
  "美团", "Meituan",
  "京东", "JD.com", "JD",
  "拼多多", "PDD", "Temu",
  "网易", "NetEase",
  "快手", "Kuaishou",
  "滴滴", "DiDi",
  "携程", "Trip.com",
  "小红书", "哔哩哔哩", "bilibili", "B站",
  "知乎", "微博", "得物", "唯品会", "去哪儿", "贝壳",
  // 硬件 / 终端
  "华为", "Huawei",
  "小米", "Xiaomi",
  "OPPO", "vivo", "荣耀", "HONOR", "一加", "realme", "传音",
  "大疆", "DJI",
  "中兴", "ZTE",
  "联想", "Lenovo",
  // 新能源 / 智能汽车
  "比亚迪", "BYD",
  "宁德时代", "CATL",
  "蔚来", "NIO",
  "理想汽车", "小鹏", "XPeng",
  "特斯拉", "Tesla",
  // AI / 芯片 / 安防
  "商汤", "旷视", "云从", "依图",
  "地平线", "寒武纪",
  "科大讯飞", "iFlytek",
  "海康威视", "海康", "大华",
  // 家电 / 制造
  "美的", "Midea", "格力", "Gree", "海尔", "Haier",
  // 法人主体别名（招聘数据里经常只出现工商注册名，不含品牌词）
  "三快", // 美团：北京三快在线科技
  "寻梦", // 拼多多：上海寻梦信息技术
  "小桔", // 滴滴：北京小桔科技
  "幻电", // 哔哩哔哩：上海幻电信息科技
  "行吟", // 小红书：行吟信息科技
  "智者天下", // 知乎：北京智者天下科技
  "微梦", // 微博：北京微梦创科
  "识装", // 得物：上海识装信息科技
  "趣拿", // 去哪儿：北京趣拿软件
  "车和家", // 理想汽车：北京车和家
  "万普拉斯", // 一加：深圳市万普拉斯
  "欧珀", // OPPO：广东欧珀移动通信
  "维沃", // vivo：维沃移动通信
];

const BIG_TECH_LOWER = BIG_TECH_KEYWORDS.map((keyword) => keyword.toLowerCase());

/** 公司名/简称里命中大厂名单即视为大厂；不区分大小写。 */
export function isBigTechCompany(...names: Array<string | null | undefined>): boolean {
  const haystack = names.filter((name): name is string => typeof name === "string" && name.trim().length > 0).join(" ").toLowerCase();
  if (!haystack) return false;
  return BIG_TECH_LOWER.some((keyword) => haystack.includes(keyword));
}
