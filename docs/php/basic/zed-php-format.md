---
title: 配置 zed 里面 PHP 的 Laravel 项目自动保存格式化
date: 2026-12-13 16:03:01
---

## 配置

在项目目录下新建`.zed`目录，里面新建`settings.json`配置文件，然后粘贴以下内容即可。

```json
{
  "languages": {
    "PHP": {
      "format_on_save": "on",
      "formatter": {
        "external": {
          "command": "/Users/wxvirus/Library/Application Support/io.yerd.Yerd/bin/php",
          "arguments": [
            "/Volumes/MOVESPEED/herd/mes/vendor/bin/pint",
            "--stdin-filename",
            "{buffer_path}",
            "--config",
            "/Volumes/MOVESPEED/herd/mes/pint.json"
          ]
        }
      }
    }
  }
}
```
