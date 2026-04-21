# 夏威夷旅行 Calendar & Sheet Agent 项目

## 项目概述
这是一个夏威夷旅行 Calendar & Sheet Agent 项目，用于协调 Google Sheet 索引以追踪夏威夷项目的进度。

## 技术栈
- **语言**: JavaScript
- **日历 API**: Google Calendar API
- **表格处理**: gspread

## 核心规范

### 时间处理规范
- 所有时间必须强制处理为 **UTC (ISO 8601)** 格式
- **杜绝时区硬编码**
- 所有日期时间字段必须统一使用 UTC 标准

### 表格规范 (Google Sheet - Main Index)
更新 Google Sheet (Main Index) 时，类别仅限以下四类：
- **食** (Food)
- **住** (Accommodation)
- **行** (Transportation)
- **游** (Sightseeing/Activities)

不允许使用其他类别分类。

### 提交流程规范
- 在执行 `git commit` 之前，必须确保 **pytest 全部 pass**
- 测试未通过的代码不得提交

## 工作指引
处理此项目相关任务时，请严格遵循以上规范。
