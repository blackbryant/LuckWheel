using Microsoft.AspNetCore.SignalR;

namespace WheelApp;

public sealed class RoomHub(RoomManager rooms) : Hub
{
    /// <summary>Server clock, used by clients to line up spin animations.</summary>
    public long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public async Task<object> AdminConnect(string roomId, string adminKey)
    {
        var state = rooms.RegisterAdmin(roomId, adminKey, Context);
        if (state is null) return new { ok = false };
        await Groups.AddToGroupAsync(Context.ConnectionId, RoomManager.AdminGroup(state.Room.RoomId));
        return new { ok = true, state };
    }

    public async Task<JoinResult> Join(string roomId, string name, string? token, string? hostKey)
    {
        var result = rooms.Join(roomId, name, token, hostKey, Context, out var replaced);
        if (!result.Ok) return result;

        var room = result.State!.RoomId;
        await Groups.AddToGroupAsync(Context.ConnectionId, RoomManager.ParticipantGroup(room));
        if (replaced is not null)
        {
            await Groups.RemoveFromGroupAsync(replaced, RoomManager.ParticipantGroup(room));
            await Clients.Client(replaced).SendAsync("Kicked", new { reason = "replaced" });
        }
        await rooms.Broadcast(rooms.GetRoom(rooms.GetConn(Context.ConnectionId)!));
        return result;
    }

    public async Task Spin()
    {
        var caller = rooms.GetConn(Context.ConnectionId) ?? throw new HubException("尚未加入房間");
        Check(rooms.Spin(caller));
        await rooms.Broadcast(rooms.GetRoom(caller));
    }

    // ---------- admin only ----------

    public Task UpdateSettings(RoomSettings settings) => AdminDo(a => rooms.UpdateSettings(a, settings));
    public Task SetTheme(string theme) => AdminDo(a => rooms.SetTheme(a, theme));
    public Task SetItems(List<WheelItem> items) => AdminDo(a => rooms.SetItems(a, items));
    public Task SetHost(string? deviceId) => AdminDo(a => rooms.SetHost(a, deviceId));
    public Task ClearHistory() => AdminDo(a => rooms.ClearHistory(a));
    public Task Unban(string deviceId) => AdminDo(a => rooms.Unban(a, deviceId));
    public Task RegenerateHostKey() => AdminDo(a => { rooms.RegenerateHostKey(a); return null; });

    public Task Kick(string[] deviceIds, bool ban) => KickCore(RequireAdmin(), deviceIds, ban);

    public Task KickAll(bool includeHost)
    {
        var admin = RequireAdmin();
        return KickCore(admin, rooms.AllParticipantIds(admin, includeHost), ban: false);
    }

    async Task KickCore(ConnInfo admin, IEnumerable<string> deviceIds, bool ban)
    {
        var kicked = rooms.Kick(admin, deviceIds, ban);
        foreach (var c in kicked)
        {
            await Groups.RemoveFromGroupAsync(c.Context.ConnectionId, RoomManager.ParticipantGroup(c.RoomId));
            await Clients.Client(c.Context.ConnectionId).SendAsync("Kicked", new { reason = ban ? "banned" : "kicked" });
            // Give the message a moment to arrive, then drop the connection. The device already has no rights.
            var ctx = c.Context;
            _ = Task.Delay(1500).ContinueWith(_ => ctx.Abort());
        }
        await rooms.Broadcast(rooms.GetRoom(admin));
    }

    async Task AdminDo(Func<ConnInfo, string?> action)
    {
        var admin = RequireAdmin();
        Check(action(admin));
        await rooms.Broadcast(rooms.GetRoom(admin));
    }

    ConnInfo RequireAdmin()
    {
        var c = rooms.GetConn(Context.ConnectionId);
        return c is { IsAdmin: true } ? c : throw new HubException("沒有權限");
    }

    static void Check(string? error)
    {
        if (error is not null) throw new HubException(error);
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        if (rooms.Disconnected(Context.ConnectionId) is { } room) await rooms.Broadcast(room);
        await base.OnDisconnectedAsync(exception);
    }
}
