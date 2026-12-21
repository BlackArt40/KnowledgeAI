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
      <MktHero />

      <!-- Features -->
      <section
        id="features"
        class="section"
      >
        <div class="section-inner">
          <div class="features-head">
            <span class="eyebrow">{{ t("page.features.s1") }}</span>
            <h2 class="h2">
              {{ t("page.features.s2") }}
            </h2>
            <p class="lead">
              {{ t("page.features.s3") }}
            </p>
          </div>
          <div class="feature-grid">
            <article
              v-for="item in [
                { id: 'chat', icon: MagicStick, title: t('page.features.s4'), desc: t('page.features.s5') },
                { id: 'agent', icon: ChatDotRound, title: t('page.features.s9'), desc: t('page.features.s10') },
                { id: 'kb', icon: Promotion, title: t('page.features.s12'), desc: t('page.features.s13') },
                { id: 'security', icon: CircleCheck, title: t('page.features.s21'), desc: t('page.features.s22') },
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
                    v-for="(source, sourceIndex) in [t('page.hero.s5'), t('page.hero.s7')]"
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
                  v-for="(file, fileIndex) in [t('page.hero.s42'), t('page.hero.s43'), t('page.hero.s44')]"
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
                  v-for="(label, index) in [t('page.hero.s48'), t('page.hero.s49'), t('page.hero.s50')]"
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
            <span class="eyebrow">{{ t("page.workflow.s8") }}</span>
            <h2 class="h2 center">
              {{ t("page.workflow.s9") }}
            </h2>
            <p class="lead center-text">
              {{ t("page.workflow.s10") }}
            </p>
          </div>
          <div class="flow-grid">
            <div
              v-for="(step, index) in [
                { id: 'upload', icon: Upload, title: t('page.workflow.s0'), desc: t('page.workflow.s1') },
                { id: 'index', icon: Collection, title: t('page.workflow.s2'), desc: t('page.workflow.s3') },
                { id: 'qa', icon: ChatLineRound, title: t('page.workflow.s4'), desc: t('page.workflow.s5') },
                { id: 'report', icon: DataAnalysis, title: t('page.workflow.s6'), desc: t('page.workflow.s7') },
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
            <span class="eyebrow">{{ t("page.pricing.s25") }}</span>
            <h2 class="h2 center">
              {{ t("page.pricing.s26") }}
            </h2>
            <p class="lead center-text">
              {{ t("page.pricing.s27") }}
            </p>
          </div>
          <div class="price-grid">
            <div
              v-for="plan in [
                {
                  id: 'free', name: t('page.pricing.s0'), price: `¥${getPlan('free').price}`, period: t('page.pricing.s1'),
                  desc: t('page.pricing.s2'), cta: t('page.pricing.s3'), featured: false,
                  features: [t('page.pricing.s4'), t('page.pricing.s5'), t('page.pricing.s6')],
                },
                {
                  id: 'pro', name: t('page.pricing.s8'), price: `¥${getPlan('pro').price}`, period: t('page.pricing.s1'),
                  desc: t('page.pricing.s9'), cta: t('page.pricing.s10'), featured: true,
                  features: [t('page.pricing.s11'), t('page.pricing.s12'), t('page.pricing.s13')],
                },
                {
                  id: 'enterprise', name: t('page.pricing.s16'), price: t('page.pricing.s17'), period: '',
                  desc: t('page.pricing.s18'), cta: t('page.pricing.s19'), featured: false,
                  features: [t('page.pricing.s20'), t('page.pricing.s21'), t('page.pricing.s22')],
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
                >{{ t("page.pricing.s28") }}</span>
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
                to="/register"
                class="price-cta"
                :class="{ primary: plan.featured }"
              >
                {{ plan.cta }}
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
              {{ t("page.cta.s2") }}<span class="cta-accent">{{ t("page.cta.s0") }}</span>
            </h2>
            <p class="cta-desc">
              {{ t("page.cta.s3") }}
            </p>
            <div class="cta-btns">
              <router-link
                to="/register"
                class="btn-primary"
              >
                {{ t("page.cta.s4") }}
                <el-icon :size="14">
                  <ArrowRight />
                </el-icon>
              </router-link>
              <router-link
                to="/login"
                class="btn-plain"
              >
                {{ t("page.cta.s1") }}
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
          >{{ t("page.navbar.s2") }}</a>
          <a
            href="/#pricing"
            class="flink"
          >{{ t("page.navbar.s4") }}</a>
          <router-link
            to="/docs"
            class="flink"
          >
            {{ t("page.navbar.s5") }}
          </router-link>
          <router-link
            to="/privacy"
            class="flink"
          >
            {{ t("page.footer.s15") }}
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
