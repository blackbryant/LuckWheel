# 多人同步輪盤（ASP.NET Core + SignalR）

規格見上層的 `多人參與輪盤.md`。

## 本機執行

```powershell
dotnet run
```

開啟 http://localhost:5080 → 建立房間。

要讓手機掃碼測試，主控台必須用這台電腦的區網 IP 開啟（例如 `http://192.168.1.23:5080`），QR Code 才會指向手機連得到的位址。第一次執行時 Windows 防火牆會詢問，請允許「私人網路」。

## 部署到 Render

1. 把 `WheelApp` 資料夾推上 GitHub（可作為 repo 根目錄，或在 Render 設定 Root Directory 為 `WheelApp`）。
2. Render → New → Blueprint，選這個 repo，會讀取 `render.yaml`。
   或 New → Web Service → Runtime 選 Docker，Health Check Path 填 `/healthz`。
3. 部署完成後開啟 Render 給的 `https://xxx.onrender.com` 即可使用。

注意事項：

- **免費方案閒置約 15 分鐘會休眠**，喚醒需數十秒。正式活動前請升級 Starter，或活動前先開啟網頁喚醒。
- **房間狀態只存在記憶體**：重新部署或服務重啟後所有房間會消失，活動進行中請勿部署。
- **只能跑單一實例**：不要調高 instance 數量。

## 結構

| 檔案 | 用途 |
| --- | --- |
| `RoomManager.cs` | 房間狀態、連線上限、踢人／封鎖、轉動邏輯（每房一把鎖） |
| `RoomHub.cs` | SignalR 介面；管理員操作都會檢查身分 |
| `wwwroot/admin.html` | 大螢幕主控台 |
| `wwwroot/join.html` | 手機參與者／主持人頁面 |
| `wwwroot/js/common.js` | 輪盤繪製、主題、音效、時間校正 |
