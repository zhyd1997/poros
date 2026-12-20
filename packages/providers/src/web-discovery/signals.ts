export const COMPENSATION_EVIDENCE =
  /(?:(?:\$|€|£|¥|USD|EUR|GBP|USDC|USDT|ETH|RMB|CNY)\s*\d[\d,]*(?:\.\d+)?\s*k?|\d[\d,]*(?:\.\d+)?\s*(?:USD|EUR|GBP|USDC|USDT|元|人民币|k\/月|k-?\d+k)|\/bounty\s+\$?\d+)/i;
export const BOUNTY_KEYWORDS =
  /\b(?:bounty|bounties|reward|algora|issuehunt|polar\.sh|gitcoin)\b|(?:悬赏|赏金)/i;
export const PAID_OSS_KEYWORDS =
  /\b(?:paid\s+open[- ]?source|open[- ]?source\s+(?:grant|grants|fellowship|stipend)|funded\s+(?:open[- ]?source|contributor)|paid\s+contributor|stipend|grant\s+program)\b|(?:付费开源|开源资助|开源奖学金)/i;
export const EXPLICIT_UNPAID_SIGNAL =
  /\b(?:unpaid\s+(?:issue|task|role|work|internship|opportunity)|no\s+(?:bounty|reward|compensation|pay)|not\s+(?:a\s+)?paid|without\s+(?:pay|compensation)|volunteer[- ]only)\b|(?:无报酬|无偿|无赏金|不提供报酬)/i;
export const BOUNTY_DISCUSSION_SIGNAL =
  /\b(?:bounty\s+(?:program|policy|guidelines|discussion|ideas?)|how\s+bounties\s+work|should\s+we\s+(?:add|offer|introduce|start)\b[^.?!]{0,40}\bbount(?:y|ies)|^rfc:)/i;
export const EXPLICIT_INACTIVE_SIGNAL =
  /(?:\b(?:this\s+(?:job|role|position|opening|posting|opportunity|listing|bounty|task)\s+(?:is\s+(?:now\s+)?(?:closed|filled|expired|archived|cancelled|canceled|completed|inactive)|has\s+(?:been\s+)?(?:closed|filled|expired|cancelled|canceled|completed|removed)|is\s+no\s+longer\s+(?:available|open|active|accepting\s+applications))|(?:position|role|job|opening|vacancy)\s+(?:is\s+|has\s+been\s+)?(?:closed|filled|expired)|no\s+longer\s+accepting\s+(?:applications|candidates|submissions)|applications?\s+(?:are|is)\s+(?:now\s+)?closed|posting\s+(?:has\s+)?expired|bounty\s+(?:has\s+been\s+)?(?:claimed|awarded|completed|closed|cancelled|canceled)|(?:cancelled|canceled)\s+bounty)\b|\[(?:closed|filled|expired|solved|completed|已关闭|已招满|已结束|已失效)\]|【(?:已关闭|已招满|已结束|已失效)】|该(?:职位|岗位|招聘|悬赏|任务)?已(?:关闭|招满|下线|失效|过期|结束|停止招聘|取消|完成)|(?:职位|岗位|招聘)已(?:关闭|招满|下线|停止|过期|结束)|已停止招聘|停止接收简历|停止投递)/i;
export const AGGREGATE_RECRUITMENT_TITLE =
  /(?:\b(?:ask\s+hn:\s*)?who(?:'s|’s|\s+is)\s+hiring\b|\b(?:monthly|weekly|quarterly)?\s*(?:hiring|job|jobs|who(?:'s|’s|\s+is)\s+hiring)\s+(?:mega)?thread\b|\b(?:open|all|active|explore)\s+bounties\b|\bbounty\s+directory\b|(?:招聘汇总|招聘合集|内推汇总|岗位汇总|悬赏列表))/i;
export const COMPANY_WIDE_HIRING_ANNOUNCEMENT =
  /\b(?:hiring\s+across\s+(?:multiple|all|engineering|product|design|several|our)\b|multiple\s+(?:open\s+)?(?:roles|positions)|all\s+open\s+(?:engineering|product|design)?\s*(?:roles|positions)|hiring\s+for\s+multiple\s+roles)\b|(?:多个岗位|全线扩招|社招校招多个岗位)/i;
export const HIRING_SIGNAL_EN =
  /(?:\[hiring\]|\b(?:we(?:'re|’re|\s+are)\s+hiring|is\s+hiring|now\s+hiring|hiring\s+(?:a|an|for|remote|full[- ]?time|senior|staff|lead|frontend|backend|fullstack|engineer|developer|designer)|looking\s+for\s+(?:a|an)\s+(?:freelance|contract|remote|senior|staff|lead|frontend|backend|full[- ]?stack|software|react|next\.?js|typescript)?\s*(?:engineer|developer|contractor|designer)|need\s+(?:a|an)\s+(?:freelance|contract|remote)?\s*(?:engineer|developer|contractor|designer)|apply\s+now|job\s+description|open\s+position)\b)/i;
export const HIRING_SIGNAL_ZH =
  /(?:招聘|诚聘|急招|内推|招人|求贤|岗位职责|任职要求|投递简历|寻找.*(?:工程师|开发|外包|设计师))/;
export const FREELANCE_SIGNAL =
  /\b(?:freelance|freelancer|contractor|contract\s+(?:work|gig|project|role)|gig|hourly\s+rate|fixed[- ]price)\b|(?:外包|兼职项目|自由职业|按小时计费)/i;
export const ROLE_TITLE_SIGNAL =
  /\b(?:engineer|developer|architect|designer|product\s+manager|scientist|analyst|sre|devops|programmer|researcher|cto|vp\s+engineering|tech\s+lead|frontend|backend|full[- ]?stack|mobile|ios|android|ml|ai)\b|(?:工程师|开发|架构师|设计师|产品经理|前端|后端|全栈|算法)/i;
const JOB_SEEKER_OR_SELF_PROMO_SIGNAL =
  /(?:\[for\s+hire\]|\b(?:looking\s+for\s+(?:a\s+job|my\s+next\s+(?:role|job|position|opportunity)|freelance\s+work|contract\s+work|work\b|roles\b)|available\s+for\s+(?:hire|freelance|contract\s+work|projects)|hire\s+me\b|open\s+to\s+work\b|seeking\s+(?:a\s+)?(?:new\s+)?(?:role|position|job|opportunities)|freelance\s+(?:services|availability)|offering\s+(?:custom\s+)?(?:freelance|web|software|full[- ]?stack)?\s*development\s+services|\bmy\s+portfolio\b)\b|(?:求职|找工作|自荐|个人接单|可接单|承接(?:各类|远程)?(?:外包|项目|开发)|提供[^\n。]{0,20}(?:外包)?开发服务|期望薪资))/i;
const PORTFOLIO_TITLE_SIGNAL = /\bportfolio\b|\bfreelance\s+services\b/i;
export const CAREER_LANDING_TITLE =
  /^(?:careers?(?:\s+(?:at|@|-|\|).*)?|jobs?(?:\s+(?:at|@|-|\|).*)?|all\s+(?:open\s+)?(?:jobs|roles|positions)|open\s+(?:roles|positions)|join\s+(?:our\s+)?team|work\s+(?:with|at)\s+us|hiring(?:\s+at\s+.*)?)$/i;
export const LISTING_AGGREGATION_TITLE =
  /^(?:top\s+\d+.*\bjobs\b|\d[\d,]*\+?\s+.*\bjobs\b|remote\s+.*\bjobs\b|search\s+jobs|browse\s+jobs|find\s+.*\bjobs\b|latest\s+.*\bjobs\b|job\s+board|(?:engineering|software|frontend|backend|developer|design|product)\s+jobs\b)/i;
export const CATEGORY_JOB_PATH_SEGMENT =
  /^\/(?:jobs?|careers?|roles?|openings?|remote-jobs)\/(?:engineering|design|product|marketing|sales|operations|finance|legal|remote|all|search|list|categories?|tags?|remote-[a-z0-9-]+-jobs)$/i;
export const BOUNTY_DIRECTORY_PATH =
  /^\/(?:$|bounties|explore|leaderboard|orgs?|[^/]+\/bounties)$/i;
export const UNRELATED_ARTICLE_TITLE =
  /\b(?:job\s+search\s+tips|how\s+to\s+(?:get\s+hired|prepare\s+for\s+interviews|write\s+a\s+resume)|interview\s+questions|salary\s+guide|career\s+advice|resume\s+template)\b/i;

export const FUNCTIONAL_JOB_ID_PARAMS = [
  "gh_jid",
  "jobId",
  "job_id",
  "jk",
  "ashby_jid",
  "req",
  "requisitionId",
  "vacancyId",
  "postingId",
];

export const CAREER_SITE_QUERY_HINT = /\b(?:careers?|job\s+openings?|jobs?)\b/i;
export const COMMUNITY_QUERY_HINT =
  /\b(?:hiring|freelance|contractor|contract|referral)\b|(?:招聘|诚聘|急招|内推|招人|外包)/i;
export const PAID_OSS_QUERY_HINT =
  /\b(?:bounty|bounties|grant|grants|fellowship|paid\s+open[- ]?source|stipend)\b|(?:悬赏|赏金|付费开源|开源资助)/i;

export function hasHiringSignal(text: string): boolean {
  return HIRING_SIGNAL_EN.test(text) || HIRING_SIGNAL_ZH.test(text);
}

export function isJobSeekerOrSelfPromo(
  title: string,
  combined: string,
): boolean {
  if (/\[hiring\]/i.test(title)) return false;
  return (
    JOB_SEEKER_OR_SELF_PROMO_SIGNAL.test(combined) ||
    PORTFOLIO_TITLE_SIGNAL.test(title)
  );
}
