using WheelApp;

var builder = WebApplication.CreateBuilder(args);

// Render injects PORT; locally default to 5080 on all interfaces so phones on the same Wi-Fi can connect.
var port = Environment.GetEnvironmentVariable("PORT") ?? "5080";
builder.WebHost.UseUrls($"http://0.0.0.0:{port}");

builder.Services.AddSignalR(o =>
{
    o.KeepAliveInterval = TimeSpan.FromSeconds(10);
    o.ClientTimeoutInterval = TimeSpan.FromSeconds(30);
    o.MaximumReceiveMessageSize = 512 * 1024; // full item lists up to 500 rows
});
builder.Services.AddSingleton<RoomManager>();
builder.Services.AddHostedService<RoomSweeper>();

var app = builder.Build();

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapGet("/healthz", () => Results.Ok("ok"));

app.MapPost("/api/rooms", (RoomManager rooms) =>
    rooms.CreateRoom() is { } room
        ? Results.Ok(new { roomId = room.Id, adminKey = room.AdminKey })
        : Results.Problem("房間數量已達上限，請稍後再試", statusCode: 503));

app.MapHub<RoomHub>("/hub/room");

app.Run();
