<script setup lang="ts">
// 营销首页（V5）：
// Navbar（登录态区分）→ Hero（含实时演示台）→ Features → Workflow →
// Pricing（三档套餐 @kai/shared/billing/plans）→ CTA → Footer。构建期由
// scripts/prerender-home.mjs 经 @vue/server-renderer 预渲染出 dist/home.html
// 保 SEO（国内搜索引擎不执行 JS），浏览器端正常挂载接管交互。
import { onMounted, ref } from "vue";
import { useTranslation } from "i18next-vue";
import {
  MagicStick, ChatDotRound, Promotion, CircleCheck, Check, ArrowRight,
  Upload, Collection, ChatLineRound, DataAnalysis, Document,
} from "@element-plus/icons-vue";
import { getPlan } from "@kai/shared/billing/plans";
import { request } from "@/api/client";
import MktNavbar from "@/components/marketing/MktNavbar.vue";
import MktHero from "@/components/marketing/MktHero.vue";
import AppLogo from "@/components/AppLogo.vue";

const { t } = useTranslation();
const signedIn = ref(false);

onMounted(async () => {
  // 头部导航反映登录态（已登录显示「进入工作台」）；/api/auth/me 未登录
  // 返回 200 {user:null}，401 豁免清单内不会跳转
  try {
    const d = await request<{ user?: { id: string } | null }>("/api/auth/me");
    signedIn.value = !!d?.user;
  } catch {
    signedIn.value = false;
  }
});
</script>

<template>
  <div class="home">
    <MktNavbar :signed-in="signedIn" />
    <main class="main">
      <MktHero :signed-in="signedIn" />

      <!-- Features -->
      <section
        id="features"
        class="section"
      >
        <div class="section-inner">
          <div class="features-head">
            <span class="eyebrow">{{ t("page.features.coreFeatures") }}</span>
            <h2 class="h2">
              {{ t("page.features.onePlatformForTheWholeKnowledge") }}
            </h2>
            <p class="lead">
              {{ t("page.features.fromDocumentIntakeToQAnd") }}
            </p>
          </div>
          <div class="feature-grid">
            <article
              v-for="item in [
                { id: 'chat', icon: MagicStick, title: t('page.features.qAndARag'), desc: t('page.features.accurateAnswersGroundedInYourPrivate') },
                { id: 'agent', icon: ChatDotRound, title: t('page.features.agentResearch'), desc: t('page.features.multipleAgentsCollaborateToPlanSearch') },
                { id: 'kb', icon: Promotion, title: t('page.features.knowledgeBaseManagement'), desc: t('page.features.dragAndDropPdfWordMarkdown') },
                { id: 'security', icon: CircleCheck, title: t('page.features.securityAndCompliance'), desc: t('page.features.n2faSessionManagementDataExportGdpr') },
              ]"
              :key="item.id"
              class="feature-card"
              :class="`feature-${item.id}`"
            >
              <span class="feature-ico">
                <el-icon :size="19">
                  <component :is="item.icon" />
                </el-icon>
              </span>
              <h3 class="feature-title">
                {{ item.title }}
              </h3>
              <p class="feature-desc">
                {{ item.desc }}
              </p>

              <div
                v-if="item.id === 'chat'"
                class="feature-visual chat-visual"
                aria-hidden="true"
              >
                <div class="answer-preview">
                  <span class="answer-spark"><el-icon :size="14"><MagicStick /></el-icon></span>
                  <span class="answer-lines"><i /><i /><i /></span>
                </div>
                <div class="source-preview">
                  <span
                    v-for="(source, sourceIndex) in [t('page.hero.n2026AiTalentReport'), t('page.hero.industryHiringTrendsWhitepaper')]"
                    :key="sourceIndex"
                    class="source-chip"
                  >
                    <el-icon :size="11"><Document /></el-icon>
                    {{ source }}
                  </span>
                </div>
              </div>

              <div
                v-else-if="item.id === 'agent'"
                class="feature-visual agent-visual"
                aria-hidden="true"
              >
                <div
                  v-for="(step, index) in [t('common.agentStages.plan'), t('common.agentStages.search'), t('common.agentStages.analyze'), t('common.agentStages.write')]"
                  :key="index"
                  class="agent-step"
                >
                  <span class="agent-check"><el-icon :size="11"><Check /></el-icon></span>
                  <span>{{ step }}</span>
                  <span class="agent-index">0{{ index + 1 }}</span>
                </div>
              </div>

              <div
                v-else-if="item.id === 'kb'"
                class="feature-visual file-stack"
                aria-hidden="true"
              >
                <div
                  v-for="(file, fileIndex) in [t('page.hero.productHandbook'), t('page.hero.operationsSop'), t('page.hero.apiDocs')]"
                  :key="fileIndex"
                  class="file-row"
                >
                  <span class="file-icon"><el-icon :size="13"><Document /></el-icon></span>
                  <span>{{ file }}</span>
                  <el-icon
                    :size="13"
                    class="file-ok"
                  >
                    <CircleCheck />
                  </el-icon>
                </div>
              </div>

              <div
                v-else
                class="feature-visual security-visual"
                aria-hidden="true"
              >
                <div
                  v-for="(label, index) in [t('page.hero.n2fa'), t('page.hero.rbac'), t('page.hero.gdpr')]"
                  :key="index"
                  class="security-item"
                >
                  <span class="security-check"><el-icon :size="12"><Check /></el-icon></span>
                  <strong>{{ label }}</strong>
                  <span class="security-line" />
                </div>
              </div>
            </article>
          </div>
        </div>
      </section>

      <!-- Workflow -->
      <section
        id="workflow"
        class="section workflow"
      >
        <div class="section-inner">
          <div class="center-head">
            <span class="eyebrow">{{ t("page.workflow.workflow") }}</span>
            <h2 class="h2 center">
              {{ t("page.workflow.fourStepsFromMaterialsToProductivity") }}
            </h2>
            <p class="lead center-text">
              {{ t("page.workflow.fromRawDocumentsToActionableResearch") }}
            </p>
          </div>
          <div class="flow-grid">
            <div
              v-for="(step, index) in [
                { id: 'upload', icon: Upload, title: t('page.workflow.uploadDocuments'), desc: t('page.workflow.bringPdfsWordFilesMarkdownAnd') },
                { id: 'index', icon: Collection, title: t('page.workflow.aiBuildsTheKnowledgeBase'), desc: t('page.workflow.automaticParsingChunkingAndIndexingMake') },
                { id: 'qa', icon: ChatLineRound, title: t('page.workflow.teamQAndA'), desc: t('page.workflow.askInNaturalLanguageAndVerify') },
                { id: 'report', icon: DataAnalysis, title: t('page.workflow.generateResearchReports'), desc: t('page.workflow.collaborativeAgentsAnalyzeAndWrite') },
              ]"
              :key="step.id"
              class="flow-card"
            >
              <div class="flow-top">
                <span class="flow-ico">
                  <el-icon :size="18">
                    <component :is="step.icon" />
                  </el-icon>
                </span>
                <span class="flow-num">0{{ index + 1 }}</span>
              </div>
              <div class="flow-text">
                <span class="flow-title">{{ step.title }}</span>
                <span class="flow-desc">{{ step.desc }}</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Pricing -->
      <section
        id="pricing"
        class="section"
      >
        <div class="section-inner narrow">
          <div class="center-head">
            <span class="eyebrow">{{ t("page.pricing.pricing") }}</span>
            <h2 class="h2 center">
              {{ t("page.pricing.simpleTransparentPricing") }}
            </h2>
            <p class="lead center-text">
              {{ t("page.pricing.startFreeAndUpgradeAsYour") }}
            </p>
          </div>
          <div class="price-grid">
            <div
              v-for="plan in [
                {
                  id: 'free', name: t('page.pricing.free'), price: `¥${getPlan('free').price}`, period: t('page.pricing.mo'),
                  desc: t('page.pricing.forPersonalUseAndSmallProjects'), cta: t('page.pricing.startFree'), featured: false,
                  features: [t('page.pricing.n100QAndAPerMonth'), t('page.pricing.n1KnowledgeBase'), t('page.pricing.upTo50Documents')],
                },
                {
                  id: 'pro', name: t('page.pricing.pro'), price: `¥${getPlan('pro').price}`, period: t('page.pricing.mo'),
                  desc: t('page.pricing.builtForHighPerformingTeams'), cta: t('page.pricing.upgradeToPro'), featured: true,
                  features: [t('page.pricing.unlimitedQAndA'), t('page.pricing.agentResearch'), t('page.pricing.n10KnowledgeBases')],
                },
                {
                  id: 'enterprise', name: t('page.pricing.enterprise'), price: t('page.pricing.custom'), period: '',
                  desc: t('page.pricing.privateDeploymentAndComplianceFor'), cta: t('page.pricing.contactSales'), featured: false,
                  features: [t('page.pricing.privateDeploymentAvailable'), t('page.pricing.sso'), t('page.pricing.sla')],
                },
              ]"
              :key="plan.id"
              class="price-card"
              :class="{ featured: plan.featured }"
            >
              <div class="price-head">
                <h3 class="price-name">
                  {{ plan.name }}
                </h3>
                <span
                  v-if="plan.featured"
                  class="price-tag"
                >{{ t("page.pricing.mostPopular") }}</span>
              </div>
              <p class="price-desc">
                {{ plan.desc }}
              </p>
              <div class="price-line">
                <span class="price-num">{{ plan.price }}</span>
                <span class="price-period">{{ plan.period }}</span>
              </div>
              <ul class="price-features">
                <li
                  v-for="(feature, featureIndex) in plan.features"
                  :key="featureIndex"
                >
                  <el-icon
                    :size="13"
                    class="ok-ico"
                  >
                    <Check />
                  </el-icon>
                  {{ feature }}
                </li>
              </ul>
              <router-link
                :to="signedIn ? '/dashboard' : '/register'"
                class="price-cta"
                :class="{ primary: plan.featured }"
              >
                {{ signedIn && plan.id === 'free' ? t('page.navbar.goToWorkspace') : plan.cta }}
              </router-link>
            </div>
          </div>
        </div>
      </section>

      <!-- CTA -->
      <section class="cta-section">
        <div class="section-inner">
          <div class="cta-card">
            <div class="cta-grid-bg" />
            <div class="cta-aurora" />
            <h2 class="cta-title">
              {{ t("page.cta.startBuildingYour") }}<span class="cta-accent">{{ t("page.cta.teamKnowledgeBase") }}</span>
            </h2>
            <p class="cta-desc">
              {{ t("page.cta.startFreeNoCreditCardRequired") }}
            </p>
            <div class="cta-btns">
              <router-link
                :to="signedIn ? '/dashboard' : '/register'"
                class="btn-primary"
              >
                {{ signedIn ? t("page.navbar.goToWorkspace") : t("page.cta.createYourFreeKnowledgeBase") }}
                <el-icon :size="14">
                  <ArrowRight />
                </el-icon>
              </router-link>
              <router-link
                v-if="!signedIn"
                to="/login"
                class="btn-plain"
              >
                {{ t("page.cta.openWorkspace") }}
              </router-link>
            </div>
          </div>
        </div>
      </section>
    </main>

    <!-- Footer -->
    <footer class="footer">
      <div class="footer-inner">
        <AppLogo />
        <nav
          class="footer-links"
          :aria-label="t('common.navFooter')"
        >
          <a
            href="/#features"
            class="flink"
          >{{ t("page.navbar.features") }}</a>
          <a
            href="/#pricing"
            class="flink"
          >{{ t("page.navbar.pricing") }}</a>
          <router-link
            to="/docs"
            class="flink"
          >
            {{ t("page.navbar.docs") }}
          </router-link>
          <router-link
            to="/privacy"
            class="flink"
          >
            {{ t("page.footer.privacyPolicy") }}
          </router-link>
        </nav>
        <p class="copyright">
          © {{ new Date().getFullYear() }} KnowledgeAI
        </p>
      </div>
    </footer>
  </div>
</template>

<style scoped src="../styles/home-view.css"></style>
