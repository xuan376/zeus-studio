# Zeus Studio

> 本项目是个人开发的开源工具，**非 Zepp 官方项目**，与 Zepp Health 无关联。
> Zepp、Zepp OS、Amazfit 等名称和商标归 Zepp Health 所有。

给 Zepp OS 开发用的桌面小工具。官方已经把 `zeus-cli` 做得挺全了，但环境配置、项目创建、构建、模拟器调试、真机预览这些步骤散落在命令行里，每次都得翻文档。这个工具把它们收到一个界面里。

目前只支持 Windows。

## 它能做什么

- **环境体检**：检查 Node、zeus-cli、模拟器、端口这些，缺什么就给什么修复办法
- **项目管理**：从官方模板创建项目，可视化编辑 app.json，带 27 条校验规则
- **构建与预览**：点按钮构建、推送到模拟器、截模拟器画面
- **真机安装**：生成二维码，手机 Zepp App 扫码装到手表
- **发布助手**：提审材料检查、截图合成、清单导出

## 安装

去 [Releases](https://github.com/xuan376/zeus-studio/releases) 下载 `Zeus-Studio-Green.zip`，解压后双击 `启动 Zeus Studio.bat`。

> 别直接双击 `electron.exe`，得用 bat 启动器。

**环境要求**：Windows 10/11，Node.js >= 22（应用启动不需要，但构建要用），zeus-cli 和模拟器可以在应用里装。

## 从源码跑

```bash
git clone https://github.com/xuan376/zeus-studio.git
cd zeus-studio/app
npm install
npm start
```

## 技术栈

Electron + 原生 HTML/CSS/JS，没用什么框架。构建走 `zeus-cli`，PTY 用 node-pty，没写 Rust 也没搭 MSVC。

## 已知问题

- 没代码签名，首次运行 SmartScreen 会拦一下，点「更多信息 → 仍要运行」就行
- 只支持 Windows
- 完整日志还得靠 Zepp App 那边采集，PC 端只能拿到一部分

## License

MIT
